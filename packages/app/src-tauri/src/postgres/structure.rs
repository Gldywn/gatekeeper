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

pub(super) fn routine_check(client: &mut Client, refs: &Value) -> Result<Value, ()> {
    if !refs.is_array() {
        return Err(());
    }
    // Restore the exact search path (including "$user") without interpolating
    // it into SQL. Use this same backend and role for the actual statement.
    client.command("SAVEPOINT routine_check").map_err(|_| ())?;
    let rows = catalog(client, include_str!("routines.sql"), json!({"refs":refs}))?;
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

pub(super) fn tables(client: &mut Client) -> Result<Value, ()> {
    client
        .command("SET LOCAL search_path = pg_catalog")
        .map_err(|_| ())?;
    let rows = client
        .query(include_str!("tables.sql"), PGRES_TUPLES_OK)
        .map_err(|_| ())?;
    let mut result = Vec::new();
    let mut bytes = 0;
    for i in 0..unsafe { pq::PQntuples(rows.0) } {
        bytes += unsafe { pq::PQgetlength(rows.0, i, 0) } as usize + 1;
        if bytes > 8 * 1024 * 1024 || i >= 5000 {
            return Err(());
        }
        result.push(rows.record(i)?);
    }
    Ok(Value::Array(result))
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
