use super::*;
use serde_json::{Value, json};

impl Rows {
    fn record(&self, row: i32) -> Result<Value, ()> {
        if row < 0
            || row >= unsafe { pq::PQntuples(self.0) }
            || unsafe { pq::PQnfields(self.0) } != 1
        {
            return Err(());
        }
        let bytes = unsafe { CStr::from_ptr(pq::PQgetvalue(self.0, row, 0)) }.to_bytes();
        serde_json::from_slice(bytes).map_err(|_| ())
    }
}

pub(super) fn databases(client: &mut Client) -> Result<Value, ()> {
    let rows=client.query(
        "SELECT pg_catalog.to_json(datname) FROM pg_catalog.pg_database
         WHERE datallowconn AND NOT datistemplate AND pg_catalog.has_database_privilege(oid, 'CONNECT')
         ORDER BY datname",
        PGRES_TUPLES_OK
    ).map_err(|_|())?;
    let mut list = Vec::new();
    for i in 0..unsafe { pq::PQntuples(rows.0) } {
        let name = rows.record(i)?;
        if name
            .as_str()
            .is_some_and(|s| crate::connection::plain(s) && !s.trim().is_empty())
        {
            list.push(name);
        }
    }
    Ok(Value::Array(list))
}

fn catalog(client: &mut Client, sql: &str, mut input: Value) -> Result<Rows, ()> {
    // Keep unqualified relation lookup in the original order, but resolve every
    // operator of our pre-approval query in pg_catalog.
    let path = client
        .query(
            "SELECT pg_catalog.to_json(pg_catalog.current_schemas(true))",
            PGRES_TUPLES_OK,
        )
        .map_err(|_| ())?
        .record(0)?;
    client
        .command("SET LOCAL search_path = pg_catalog")
        .map_err(|_| ())?;
    // The recursive closures look costly to the planner, and compiling them takes far
    // longer than running them. The savepoint, or the inspection rollback, restores it.
    client.command("SET LOCAL jit = off").map_err(|_| ())?;
    let sql = CString::new(sql).map_err(|_| ())?;
    input["path"] = path;
    let value = CString::new(input.to_string()).map_err(|_| ())?;
    let rows = unsafe {
        Rows(pq::PQexecParams(
            client.0,
            sql.as_ptr(),
            1,
            ptr::null(),
            [value.as_ptr()].as_ptr(),
            ptr::null(),
            ptr::null(),
            0,
        ))
    };
    if rows.0.is_null()
        || unsafe { pq::PQresultStatus(rows.0) } != PGRES_TUPLES_OK
        || !client.utf8()
    {
        return Err(());
    }
    Ok(rows)
}

fn check(client: &mut Client, query: &str, input: Value) -> Result<Value, ()> {
    // Restore the exact search path (including "$user") without interpolating
    // it into SQL. Use this same backend and role for the actual statement.
    client.command("SAVEPOINT routine_check").map_err(|_| ())?;
    let rows = catalog(client, query, input)?;
    if unsafe { pq::PQntuples(rows.0) } != 1 {
        return Err(());
    }
    let check = rows.record(0)?;
    client
        .command("ROLLBACK TO SAVEPOINT routine_check")
        .map_err(|_| ())?;
    client
        .command("RELEASE SAVEPOINT routine_check")
        .map_err(|_| ())?;
    Ok(check)
}

/// `used` lists the columns of each relation the read names. Null judges every column.
pub(super) fn routine_check(client: &mut Client, refs: &Value, used: &Value) -> Result<Value, ()> {
    if !refs.is_array() {
        return Err(());
    }
    let input = json!({"refs":refs,"used":used});
    check(client, include_str!("routines.sql"), input)
}

/// Returns the permission check and the first relation that holds the read, because it is not data
/// stored in this database (`false` without one), then the columns the read uses in each relation
/// (null if a name could not be bound).
pub(super) fn permissions(client: &mut Client, input: &Value) -> Result<(Value, Value, Value), ()> {
    let plan = &input["plan"];
    if !plan["sources"].is_array() || !plan["fields"].is_array() {
        return Err(());
    }
    let mut resolved = check(
        client,
        concat!(include_str!("readable.sql"), include_str!("references.sql")),
        json!({"sources":plan["sources"]}),
    )?;
    references::resolve(plan, &mut resolved, &input["marks"])?;
    let check = evaluate_permissions(&resolved, plan, &input["marks"])?;
    let check = confirmed(check, &input["exempt"]);
    Ok((check, resolved["outside"].take(), resolved["used"].take()))
}

/// A model answered without the names in `relied`. Each of them must still show only excluded
/// columns, in this very session and under the current settings. Otherwise nothing is certain.
fn confirmed(check: Value, relied: &Value) -> Value {
    let current = check["exempt"].as_array().map_or(&[][..], Vec::as_slice);
    let mut relied = relied.as_array().into_iter().flatten();
    if relied.all(|place| current.contains(place)) {
        return check;
    }
    json!({"unresolved":true,"hits":check["hits"],"columns":[]})
}

fn evaluate_permissions(resolved: &Value, plan: &Value, marks: &Value) -> Result<Value, ()> {
    use std::collections::BTreeMap;
    let mut unresolved = plan["unresolved"] != false || resolved["unresolved"] != false;
    let targets = resolved["targets"].as_array().ok_or(())?;
    if targets.len() > 32768 {
        return Err(());
    }
    let mut rules = BTreeMap::new();
    for mark in marks.as_array().ok_or(())? {
        rules.insert(
            (
                mark["schema"].as_str().ok_or(())?,
                mark["table"].as_str().ok_or(())?,
                mark["column"].as_str(),
                mark["property"].as_str().ok_or(())?,
            ),
            mark["value"].as_bool().ok_or(())?,
        );
    }
    let mut hits = BTreeMap::new();
    let mut columns = Vec::new();
    for target in targets {
        let schema = target["schema"].as_str().ok_or(())?;
        let table = target["table"].as_str().ok_or(())?;
        let column = target["column"].as_str();
        let mut indirect = Vec::new();
        for property in ["always_ask", "personal_data", "client_data"] {
            let explicit = rules.get(&(schema, table, column, property));
            if explicit.or_else(|| rules.get(&(schema, table, None, property))) == Some(&true) {
                let source = if explicit.is_some() { column } else { None };
                if hits.len() >= MAX_PERMISSION_HITS {
                    unresolved = true;
                    break;
                }
                if property != "always_ask" && target["direct"] != true {
                    indirect.push(property);
                }
                hits.insert(
                    (
                        schema.to_owned(),
                        table.to_owned(),
                        source.map(str::to_owned),
                        property,
                    ),
                    json!({"schema":schema,"table":table,"column":source,"property":property}),
                );
            }
        }
        // A view or partition may have many possible dependencies. Only
        // matching data marks can be offered after an actual permission hold.
        if plan["read"] == true && column.is_some() && target["editable"] == true {
            if target["direct"] == true {
                columns.push(json!({"schema":schema,"table":table,"column":column}));
            } else if !indirect.is_empty() {
                columns.push(
                    json!({"schema":schema,"table":table,"column":column,"indirect":indirect}),
                );
            }
        }
    }
    let listed = |name: &str| resolved[name].as_array().filter(|list| !list.is_empty());
    let exempt = listed("exempt").filter(|_| !unresolved);
    let mut excluded = listed("excluded");
    // Never offer a correction or learn from a partial resolution.
    if unresolved || serde_json::to_vec(&columns).map_err(|_| ())?.len() > 512 * 1024 {
        columns.clear();
        excluded = None;
    }
    let mut check = json!({"unresolved":unresolved,"hits":hits.into_values().collect::<Vec<_>>(),"columns":columns});
    for (name, list) in [("exempt", exempt), ("excluded", excluded)] {
        if let Some(list) = list {
            check[name] = json!(list);
        }
    }
    Ok(check)
}

// The plans come from the service's own reader (`writes the plans the native tests read`).
#[test]
fn only_a_certain_name_of_an_excluded_column_is_exempt() {
    let tables = json!({
        "members": ["id", "company_left", "company_name", "email", "api_token"],
        "teams": ["id", "company_left", "label"],
        "flags": ["company_left"],
        // The tables of test-db, for the ordinary forms.
        "users": ["id", "email", "full_name", "phone", "company_id", "created_at"],
        "products": ["id", "sku", "product_name", "price"],
        "orders": ["id", "user_id", "status", "total", "created_at"],
        "order_items": ["id", "order_id", "product_id", "quantity", "unit_price"],
    });
    let mark = |table: &str| json!({"schema":"public","table":table,"column":"company_left","property":"client_data","value":false});
    let no = |table: &str| {
        let mut mark = mark(table);
        mark["excluded"] = json!(true);
        mark
    };
    // An exception saved before No existed still sends its column to the model.
    let marks = json!([no("members"), no("flags"), mark("teams")]);
    let mut unbound = vec![];
    for line in include_str!("plans.jsonl").lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        let (sql, plan) = (case["sql"].as_str().unwrap(), &case["plan"]);
        let (mut sources, mut targets) = (vec![], vec![]);
        for (i, source) in plan["sources"].as_array().unwrap().iter().enumerate() {
            let (name, columns) = (&source["name"], &tables[source["name"].as_str().unwrap()]);
            sources.push(json!({"name":name,"nspname":"public","columns":columns}));
            targets.push(json!({"schema":"public","table":name,"origins":[i],"editable":columns}));
        }
        let mut resolved = json!({"sources":sources,"targets":targets,"unresolved":false});
        references::resolve(plan, &mut resolved, &marks).unwrap();
        let check = evaluate_permissions(&resolved, plan, &marks).unwrap();
        assert_eq!(check["unresolved"], false, "{sql}");
        // A read the driver cannot bind is just as quiet as one without a No.
        if !resolved["used"].is_array() {
            unbound.push(sql.to_owned());
        }
        let mut places: Vec<_> = check["exempt"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|place| {
                assert_eq!(place["property"], "client_data", "{sql}");
                place["at"].as_u64().unwrap()
            })
            .collect();
        places.sort();
        assert_eq!(json!(places), case["places"], "{sql}");
    }
    // A name of two tables, one a function can give too, and one no table has.
    assert_eq!(
        unbound,
        [
            "SELECT company_left FROM members JOIN teams ON true",
            "SELECT company_left FROM flags, generate_series(1, 2) g",
            r#"SELECT "Company_left" FROM members"#,
        ]
    );
}

#[test]
fn a_run_needs_every_place_its_model_check_left_out() {
    let place = |at: u32| json!({"at":at,"property":"client_data"});
    let check = json!({"unresolved":false,"hits":[],"columns":[],"exempt":[place(7),place(21)]});
    for relied in [Value::Null, json!([]), json!([place(21)])] {
        assert_eq!(confirmed(check.clone(), &relied), check);
    }
    let mut other = place(7);
    other["property"] = json!("personal_data");
    for relied in [json!([place(7), place(9)]), json!([other])] {
        let held = confirmed(check.clone(), &relied);
        assert_eq!(held, json!({"unresolved":true,"hits":[],"columns":[]}));
    }
    let edited = json!({"unresolved":false,"hits":[],"columns":[]});
    assert_eq!(confirmed(edited, &json!([place(7)]))["unresolved"], true);
}

#[test]
fn a_choice_for_a_related_table_or_another_category_keeps_the_question() {
    let plan = json!({"read":true,"unresolved":false,"sources":[{"name":"orders"}],
        "items":[{"source":0}],
        "fields":[{"scope":[[0]],"name":"code","at":7}]});
    let resolved = json!({"unresolved":false,
    "sources":[{"name":"orders","nspname":"public","columns":["id","code"]}],
    "targets":[
        {"schema":"public","table":"orders","origins":[0],"dependencies":null,"editable":["id","code"]},
        {"schema":"public","table":"orders_2024","origins":[0],"dependencies":null,"editable":["id","code"]},
    ]});
    let mark = |table: &str, extra: Value| {
        let mut mark = json!({"schema":"public","table":table,"column":"code","property":"client_data","value":false});
        for (key, value) in extra.as_object().unwrap() {
            mark[key] = value.clone();
        }
        mark
    };
    let check = |marks: Vec<Value>| {
        let (mut resolved, marks) = (resolved.clone(), json!(marks));
        references::resolve(&plan, &mut resolved, &marks).unwrap();
        evaluate_permissions(&resolved, &plan, &marks).unwrap()
    };
    let no = mark("orders", json!({"excluded":true}));
    let settled = check(vec![no.clone()]);
    assert_eq!(
        settled["exempt"],
        json!([{"at":7,"property":"client_data"}])
    );
    assert_eq!(
        settled["excluded"],
        json!([{"schema":"public","table":"orders","column":"code","property":"client_data"}])
    );
    // Beside a table of the same name whose column is open, a bare name could mean either.
    let twin = |second: Value| {
        let mut plan = plan.clone();
        plan["sources"] = json!([{"name":"orders"},{"name":"orders","schema":"old"}]);
        plan["items"] = json!([{"source":0},{"source":1,"alias":"o"}]);
        plan["fields"] = json!([{"scope":[[0]],"name":"code","at":7},
            {"scope":[[1]],"name":"code","qualifier":"o","at":13}]);
        let mut resolved = resolved.clone();
        let mut other = resolved["sources"][0].clone();
        other["nspname"] = json!("old");
        resolved["sources"].as_array_mut().unwrap().push(other);
        let marks = json!([no, second]);
        references::resolve(&plan, &mut resolved, &marks).unwrap();
        evaluate_permissions(&resolved, &plan, &marks).unwrap()
    };
    let old = |extra| {
        let mut mark = mark("orders", extra);
        mark["schema"] = json!("old");
        mark
    };
    let one = twin(old(json!({"value":true})));
    assert_eq!(one["exempt"], settled["exempt"]);
    assert!(one["excluded"].is_null());
    let both = twin(old(json!({"excluded":true})));
    assert_eq!(both["exempt"].as_array().unwrap().len(), 2);
    assert_eq!(both["excluded"].as_array().unwrap().len(), 2);
    // A legacy exception still sends the column to the model.
    assert!(check(vec![mark("orders", json!({}))])["exempt"].is_null());
    let part = |extra| check(vec![no.clone(), mark("orders_2024", extra)]);
    assert!(part(json!({}))["exempt"].is_null());
    assert_eq!(part(json!({"excluded":true}))["exempt"], settled["exempt"]);
    // A No on the partition alone says nothing about the parent the read names.
    assert!(check(vec![mark("orders_2024", json!({"excluded":true}))])["exempt"].is_null());
    let held = part(json!({"value":true}));
    assert_eq!(held["hits"][0]["table"], "orders_2024");
    assert!(held["exempt"].is_null());
}

#[test]
fn incomplete_or_oversized_lists_never_offer_partial_corrections() {
    let plan = json!({"read":true,"unresolved":false});
    let target =
        json!({"schema":"public","table":"orders","column":"email","editable":true,"direct":true});
    let marks =
        json!([{"schema":"public","table":"orders","property":"personal_data","value":true}]);
    let check = |targets: Vec<Value>, unresolved: bool| {
        evaluate_permissions(
            &json!({"targets":targets,"unresolved":unresolved}),
            &plan,
            &marks,
        )
        .unwrap()
    };
    let partial = check(vec![target.clone()], true);
    assert_eq!(partial["columns"], json!([]));
    let large = check(vec![target.clone(); 10000], false);
    assert_eq!(large["columns"].as_array().unwrap().len(), 0);
    assert_eq!(large["hits"][0]["property"], "personal_data");
    let table_only = check(
        vec![json!({"schema":"public","table":"orders","column":null})],
        false,
    );
    assert_eq!(table_only["columns"], json!([]));
    assert_eq!(table_only["hits"][0]["property"], "personal_data");
    let mut targets = vec![];
    let mut marks = vec![];
    for i in 0..65 {
        let mut field = target.clone();
        field["column"] = json!(format!("item_{i}"));
        targets.push(field.clone());
        field["property"] = json!("always_ask");
        field["value"] = json!(true);
        marks.push(field);
    }
    let many = evaluate_permissions(
        &json!({"targets":targets,"unresolved":false}),
        &plan,
        &json!(marks),
    )
    .unwrap();
    assert_eq!(many["unresolved"], true);
    assert_eq!(many["columns"], json!([]));
}

pub(super) fn inspect(client: &mut Client, relations: Value) -> Result<Value, ()> {
    let rows = catalog(
        client,
        include_str!("inspect.sql"),
        json!({"relations":relations}),
    )?;
    let mut result = Vec::new();
    let mut size = 0;
    for i in 0..unsafe { pq::PQntuples(rows.0) } {
        size += unsafe { pq::PQgetlength(rows.0, i, 0) };
        if size > 512 * 1024 {
            return Err(());
        }
        result.push(rows.record(i)?);
    }
    Ok(Value::Array(result))
}

pub(super) fn tables(client: &mut Client, input: &Value) -> Result<Value, ()> {
    client
        .command("SET LOCAL search_path = pg_catalog")
        .map_err(|_| ())?;
    let schema = input["schema"] == true;
    let sql = CString::new(if schema {
        client.command("SET LOCAL jit = off").map_err(|_| ())?;
        concat!(include_str!("readable.sql"), include_str!("schema.sql"))
    } else {
        concat!(include_str!("readable.sql"), include_str!("tables.sql"))
    })
    .map_err(|_| ())?;
    let value = CString::new(input.to_string()).map_err(|_| ())?;
    // One snapshot and one login even for a large catalog. Bound memory before
    // libpq can buffer every column name of every relation at once.
    unsafe {
        if pq::PQsendQueryParams(
            client.0,
            sql.as_ptr(),
            1,
            ptr::null(),
            [value.as_ptr()].as_ptr(),
            ptr::null(),
            ptr::null(),
            0,
        ) != 1
            || pq::PQsetSingleRowMode(client.0) != 1
        {
            return Err(());
        }
    }
    let mut result = Vec::new();
    let mut bytes = 0;
    loop {
        let row = Rows(unsafe { pq::PQgetResult(client.0) });
        if row.0.is_null() || !client.utf8() {
            return Err(());
        }
        match unsafe { pq::PQresultStatus(row.0) } {
            PGRES_TUPLES_OK => break,
            PGRES_SINGLE_TUPLE => {
                bytes += unsafe { pq::PQgetlength(row.0, 0, 0) } as usize + 1;
                if bytes > 16 * 1024 * 1024 || result.len() >= 64000 {
                    return Err(());
                }
                result.push(row.record(0)?);
            }
            _ => return Err(()),
        }
    }
    if !Rows(unsafe { pq::PQgetResult(client.0) }).0.is_null() {
        return Err(());
    }
    if schema {
        diagram(result)
    } else if input["count"] == true {
        Ok(result.pop().unwrap_or(json!(0)))
    } else {
        Ok(Value::Array(result))
    }
}

// PostgreSQL numbers can have gaps after a drop or a partial grant. Only
// positions within the visible arrays leave the driver, never catalog IDs.
fn diagram(rows: Vec<Value>) -> Result<Value, ()> {
    use std::collections::BTreeMap;

    #[derive(serde::Deserialize)]
    struct Table {
        id: u32,
        schema: String,
        table: String,
        columns: Vec<(i16, String, Option<String>)>,
        keys: Vec<(Vec<i16>, u32, Option<Vec<i16>>)>,
        partial: bool,
    }
    let tables: Vec<Table> = rows
        .into_iter()
        .map(serde_json::from_value)
        .collect::<Result<_, _>>()
        .map_err(|_| ())?;
    let mut ids = BTreeMap::new();
    let mut result = Vec::new();
    for (i, t) in tables.iter().enumerate() {
        if ids.insert(t.id, i).is_some() || !t.columns.windows(2).all(|c| c[0].0 < c[1].0) {
            return Err(());
        }
        let columns: Vec<_> = t.columns.iter().map(|(_, name, ty)| (name, ty)).collect();
        result.push(json!({"schema":t.schema,"table":t.table,"columns":columns,
            "partial":t.partial || t.columns.iter().any(|c| c.2.is_none()),
            "primaryKey":[],"foreignKeys":[]}));
    }
    let positions = |i: usize, key: &[i16]| {
        key.iter()
            .map(|n| tables[i].columns.binary_search_by_key(n, |c| c.0).ok())
            .collect::<Option<Vec<_>>>()
    };
    for (i, t) in tables.iter().enumerate() {
        for (src, id, dst) in &t.keys {
            if src.is_empty() {
                return Err(());
            }
            let columns = positions(i, src);
            if *id == 0 && dst.is_none() {
                if let Some(key) = columns {
                    result[i]["primaryKey"] = json!(key);
                } else {
                    result[i]["partial"] = json!(true);
                }
                continue;
            }
            let Some(&j) = ids.get(id) else {
                result[i]["partial"] = json!(true);
                continue;
            };
            let references = dst
                .as_ref()
                .filter(|d| d.len() == src.len())
                .and_then(|d| positions(j, d));
            if let (Some(a), Some(b)) = (columns, references) {
                let pairs: Vec<_> = a.into_iter().zip(b).collect();
                result[i]["foreignKeys"]
                    .as_array_mut()
                    .ok_or(())?
                    .push(json!({"target":j,"pairs":pairs}));
            } else {
                result[i]["partial"] = json!(true);
                result[j]["partial"] = json!(true);
            }
        }
    }
    Ok(Value::Array(result))
}

#[test]
fn diagram_keeps_whole_keys_in_constraint_order_only() {
    let source = json!({"schema":"a.b","table":"orders","id":13,"partial":false,
        "columns":[[1,"<id>","integer"],[4,"a.b","text"]],
        "keys":[[[1,4],0,null],[[4,1],11,[2,1]]]});
    let target = json!({"schema":"a","table":"orders","id":11,"partial":false,
        "columns":[[1,"id","integer"],[2,"name","text"]],"keys":[]});
    let visible = diagram(vec![source.clone(), target.clone()]).unwrap();
    assert_eq!(
        visible[0],
        json!({"schema":"a.b","table":"orders","partial":false,
        "columns":[["<id>","integer"],["a.b","text"]],"primaryKey":[0,1],
        "foreignKeys":[{"target":1,"pairs":[[1,1],[0,0]]}]})
    );
    let absent = diagram(vec![source.clone()]).unwrap();
    assert_eq!(absent[0]["foreignKeys"], json!([]));
    assert_eq!(absent[0]["partial"], true);
    for side in 0..2 {
        let mut rows = vec![source.clone(), target.clone()];
        rows[side]["columns"].as_array_mut().unwrap().pop();
        let partial = diagram(rows).unwrap();
        assert_eq!(partial[0]["foreignKeys"], json!([]));
        assert_eq!(partial[0]["partial"], true);
        assert_eq!(partial[1]["partial"], true);
        if side == 0 {
            assert_eq!(partial[0]["primaryKey"], json!([]));
        }
    }
}

pub(super) fn describe(client: &mut Client, include: bool) -> Result<Value, ()> {
    let mut result=client.query("SELECT pg_catalog.json_build_object('databaseName',pg_catalog.current_database(),'schema',pg_catalog.current_schema())",PGRES_TUPLES_OK)
        .map_err(|_|())?.record(0)?;
    result["capturedAt"] = json!(crate::executor::now());
    if include {
        // Resolve catalog functions independently of any application schema.
        client
            .command("SET LOCAL search_path = pg_catalog")
            .map_err(|_| ())?;
        let rows = client
            .query(include_str!("structure.sql"), PGRES_TUPLES_OK)
            .map_err(|_| ())?;
        let count = unsafe { pq::PQntuples(rows.0) };
        let mut tables = Vec::new();
        let mut bytes = 0;
        for i in 0..count.min(5000) {
            bytes += unsafe { pq::PQgetlength(rows.0, i, 0) } as usize + 1;
            if bytes > 8 * 1024 * 1024 {
                break;
            }
            tables.push(rows.record(i)?);
        }
        result["complete"] = json!(tables.len() == count as usize);
        result["tables"] = Value::Array(tables);
    }
    Ok(result)
}
