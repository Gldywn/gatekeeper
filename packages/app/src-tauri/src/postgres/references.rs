use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
struct Source<'a> {
    name: &'a str,
    nspname: &'a str,
    columns: Vec<&'a str>,
}

#[derive(Deserialize)]
struct Item<'a> {
    alias: Option<&'a str>,
    rename: Option<Vec<&'a str>>,
    source: Option<usize>,
    outputs: Option<Vec<&'a str>>,
    copies: Option<Vec<Option<usize>>>,
    left: Option<usize>,
    right: Option<usize>,
    keys: Option<Vec<&'a str>>,
    natural: Option<bool>,
    #[serde(rename = "usingAlias")]
    using_alias: Option<&'a str>,
}

#[derive(Deserialize)]
struct Field<'a> {
    name: Option<&'a str>,
    qualifier: Option<&'a str>,
    schema: Option<&'a str>,
    scope: Vec<Vec<usize>>,
    output: Option<bool>,
    group: Option<bool>,
    at: Option<usize>,
    copy: Option<usize>,
}

#[derive(Clone, Copy)]
enum Origin<'a> {
    Catalog(usize, &'a str),
    // A derived output that hands over an earlier field unchanged.
    Copy(usize),
    // A merged key has already counted both inputs, and a computed output has
    // already counted its expression.
    Other,
}

type Column<'a> = (&'a str, Origin<'a>);
#[derive(Default)]
struct Row<'a> {
    columns: Vec<Column<'a>>,
    unknown: bool,
    labels: Vec<(&'a str, Option<&'a str>, Option<usize>)>,
}

// Every column one field can show, or None as soon as one of them is not certain.
type Reach<'a> = Option<BTreeSet<(usize, &'a str)>>;

struct Trace<'a> {
    uses: Vec<BTreeMap<&'a str, bool>>,
    fields: Vec<(Option<usize>, Reach<'a>)>,
    current: Reach<'a>,
}

impl<'a> Trace<'a> {
    fn record(&mut self, column: Column<'a>, direct: bool) {
        if let Origin::Catalog(id, name) = column.1 {
            *self.uses[id].entry(name).or_default() |= direct;
        }
        self.follow(column.1);
    }

    fn follow(&mut self, origin: Origin<'a>) {
        let more = match origin {
            Origin::Catalog(id, name) => Some(BTreeSet::from([(id, name)])),
            Origin::Copy(field) => self.fields.get(field).and_then(|f| f.1.clone()),
            Origin::Other => None,
        };
        self.current = self.current.take().zip(more).map(|(mut all, more)| {
            all.extend(more);
            all
        });
    }
}

fn one<'a>(row: &Row<'a>, key: &str) -> Option<Column<'a>> {
    let mut found = row.columns.iter().filter(|c| c.0 == key);
    let col = *found.next()?;
    (!row.unknown && found.next().is_none()).then_some(col)
}

fn bind<'a>(
    items: Vec<Item<'a>>,
    fields: Vec<Field<'a>>,
    sources: &[Source<'a>],
) -> Option<Trace<'a>> {
    let mut trace = Trace {
        uses: vec![BTreeMap::new(); sources.len()],
        fields: Vec::new(),
        current: None,
    };
    let mut rows: Vec<Row> = Vec::new();
    for (id, item) in items.into_iter().enumerate() {
        let mut row = Row::default();
        if let Some(index) = item.source {
            let s = sources.get(index)?;
            row.columns = s
                .columns
                .iter()
                .map(|&name| (name, Origin::Catalog(index, name)))
                .collect();
            row.labels.push((s.name, Some(s.nspname), Some(id)));
        } else if let Some(left) = item.left {
            let a = rows.get(left)?;
            let b = rows.get(item.right?)?;
            let mut keys = item.keys?;
            if item.natural == Some(true) {
                if a.unknown || b.unknown {
                    return None;
                }
                let names: BTreeSet<_> = b.columns.iter().map(|c| c.0).collect();
                keys.extend(a.columns.iter().map(|c| c.0).filter(|k| names.contains(k)));
            }
            let mut merged = BTreeSet::new();
            for key in keys {
                if !merged.insert(key) {
                    return None;
                }
                for side in [a, b] {
                    trace.record(one(side, key)?, true);
                }
                row.columns.push((key, Origin::Other));
            }
            for side in [a, b] {
                row.columns
                    .extend(side.columns.iter().filter(|c| !merged.contains(c.0)));
                row.labels.extend_from_slice(&side.labels);
                row.unknown |= side.unknown;
            }
            // PostgreSQL exposes only the merged keys under this name.
            if let Some(alias) = item.using_alias {
                row.labels.push((alias, None, None));
            }
        } else if let Some(names) = item.outputs {
            let copies = item.copies.unwrap_or_default();
            row.columns = names
                .into_iter()
                .enumerate()
                .map(|(i, name)| {
                    let copy = copies.get(i).copied().flatten();
                    (name, copy.map_or(Origin::Other, Origin::Copy))
                })
                .collect();
        } else {
            row.unknown = true;
        }
        if let Some(alias) = item.alias {
            row.labels = vec![(alias, None, Some(id))];
        }
        if let Some(names) = item.rename {
            if row.unknown && item.left.is_some() && !names.is_empty() {
                return None;
            }
            for (column, name) in row.columns.iter_mut().zip(names) {
                column.0 = name;
            }
        }
        rows.push(row);
    }
    for f in fields {
        let direct = f.output != Some(true);
        let mut whole = None;
        let mut unknown = false;
        trace.current = Some(BTreeSet::new());
        // A sort or a group can mean the result alias, whatever input has the same name.
        if !direct || f.group == Some(true) {
            trace.follow(f.copy.map_or(Origin::Other, Origin::Copy));
        }
        'field: {
            for level in f.scope {
                let mut found = None;
                for index in level {
                    let row = rows.get(index)?;
                    for &(label, schema, id) in &row.labels {
                        if Some(label) == f.qualifier && (f.schema.is_none() || schema == f.schema)
                        {
                            let Some(id) = id else {
                                trace.current = None;
                                break 'field;
                            };
                            let owner = rows.get(id)?;
                            if owner.unknown {
                                trace.current = None;
                            }
                            if let Some(name) = f.name {
                                if !owner.unknown {
                                    trace.record(one(owner, name)?, direct);
                                } else if !owner.columns.is_empty() {
                                    return None;
                                }
                            } else {
                                for &c in &owner.columns {
                                    trace.record(c, direct);
                                }
                            }
                            break 'field;
                        }
                        if Some(label) == f.name && whole.is_none() {
                            whole = Some(id);
                        }
                    }
                    if f.qualifier.is_some() {
                        continue;
                    }
                    unknown |= row.unknown;
                    if row.unknown {
                        trace.current = None;
                    }
                    if let Some(name) = f.name {
                        for &c in &row.columns {
                            if c.0 == name && found.replace(c).is_some() {
                                return None;
                            }
                        }
                    } else {
                        for &c in &row.columns {
                            trace.record(c, direct);
                        }
                    }
                }
                if f.qualifier.is_none() && f.name.is_none() {
                    break 'field;
                }
                if let Some(c) = found {
                    // An unnamed output may shadow a catalog column in this or an outer scope.
                    if unknown && matches!(c.1, Origin::Catalog(..)) {
                        return None;
                    }
                    trace.record(c, direct);
                    break 'field;
                }
            }
            if !direct || f.group == Some(true) {
                break 'field;
            }
            if f.qualifier.is_some() {
                return None;
            }
            // A bare name denotes a whole row only after column lookup, including outer scopes.
            if unknown && whole.is_none() {
                break 'field;
            }
            let Some(id) = whole? else {
                trace.current = None;
                break 'field;
            };
            let row = rows.get(id)?;
            if row.unknown {
                trace.current = None;
            }
            for &c in &row.columns {
                if unknown && matches!(c.1, Origin::Catalog(..)) {
                    return None;
                }
                trace.record(c, true);
            }
        }
        let reach = trace.current.take().filter(|reach| !reach.is_empty());
        trace.fields.push((f.at, reach));
    }
    Some(trace)
}

#[derive(Deserialize)]
struct Table<'a> {
    schema: &'a str,
    table: &'a str,
    origins: Option<Vec<usize>>,
    dependencies: Option<Vec<Option<&'a str>>>,
    editable: BTreeSet<&'a str>,
}

/// The places in the statement that show only columns a person excluded from one kind of data, and
/// those columns. A place is where a field starts in the original text.
fn exclusions(
    uses: &[BTreeMap<&str, bool>],
    fields: &[(Option<usize>, Reach)],
    sources: &[Source],
    tables: &[Table],
    marks: &Value,
) -> Result<(Vec<Value>, Vec<Value>), ()> {
    let mut saved = BTreeMap::new();
    let mut any = false;
    for m in marks.as_array().ok_or(())? {
        let no = m["excluded"] == true;
        any |= no;
        let table = (
            m["schema"].as_str().ok_or(())?,
            m["table"].as_str().ok_or(())?,
        );
        let property = m["property"].as_str().ok_or(())?;
        saved.insert((table, m["column"].as_str(), property), no);
    }
    let (mut exempt, mut excluded) = (vec![], vec![]);
    if !any {
        return Ok((exempt, excluded));
    }
    for property in ["personal_data", "client_data"] {
        let (mut settled, mut open) = (BTreeSet::new(), BTreeSet::new());
        for (source, used) in uses.iter().enumerate() {
            let own = (sources[source].nspname, sources[source].name);
            for &column in used.keys() {
                // The choice belongs to the table the read names. A parent or a partition of it
                // with another choice for this column keeps the question open.
                let no = saved.get(&(own, Some(column), property)) == Some(&true)
                    && tables
                        .iter()
                        .filter(|t| t.origins.iter().flatten().any(|i| *i == source))
                        .all(|t| {
                            let table = (t.schema, t.table);
                            saved
                                .get(&(table, Some(column), property))
                                .or_else(|| saved.get(&(table, None, property)))
                                != Some(&false)
                        });
                if no {
                    settled.insert((source, column));
                } else {
                    open.insert((own.1, column));
                }
            }
        }
        // The window knows a table without its schema when the statement leaves it out.
        for &(source, column) in &settled {
            let Source { nspname, name, .. } = sources[source];
            if !open.contains(&(name, column)) {
                excluded.push(serde_json::json!({"schema":nspname,"table":name,"column":column,"property":property}));
            }
        }
        for (at, reach) in fields {
            if let (Some(at), Some(reach)) = (at, reach)
                && reach.is_subset(&settled)
            {
                exempt.push(serde_json::json!({"at":at,"property":property}));
            }
        }
    }
    Ok((exempt, excluded))
}

pub(super) fn resolve(plan: &Value, resolved: &mut Value, marks: &Value) -> Result<(), ()> {
    let tables = Vec::<Table>::deserialize(&resolved["targets"]).map_err(|_| ())?;
    if tables.len() > 32768 {
        return Err(());
    }
    let items = Vec::<Item>::deserialize(&plan["items"]).map_err(|_| ())?;
    let fields = Vec::<Field>::deserialize(&plan["fields"]).map_err(|_| ())?;
    let incomplete = resolved["unresolved"] != false || plan["unresolved"] != false;
    let sources = resolved["sources"].as_array().ok_or(())?;
    if sources.len() != plan["sources"].as_array().ok_or(())?.len() {
        return Err(());
    }
    let bound = if incomplete || plan["tablesOnly"] == true {
        None
    } else {
        let sources = Vec::<Source>::deserialize(&resolved["sources"]).map_err(|_| ())?;
        bind(items, fields, &sources).map(|trace| (trace, sources))
    };
    let Some((Trace { uses, fields, .. }, sources)) = bound else {
        // Only the catalog knows the full relation closure. Keep its positive
        // marks for the card without claiming that the query reads each one.
        let names: BTreeSet<_> = tables.iter().map(|t| (t.schema, t.table)).collect();
        let mut marked = vec![];
        for m in marks.as_array().ok_or(())? {
            if m["value"] == true
                && names.contains(&(
                    m["schema"].as_str().ok_or(())?,
                    m["table"].as_str().ok_or(())?,
                ))
            {
                marked.push(m.clone());
            }
        }
        resolved["unresolved"] = Value::Bool(incomplete || !marked.is_empty());
        resolved["targets"] = Value::Array(marked);
        return Ok(());
    };
    let (exempt, excluded) = exclusions(&uses, &fields, &sources, &tables, marks)?;
    // The routine check judges only the types of these columns.
    let used: Vec<_> = uses
        .iter()
        .zip(&sources)
        .map(|(columns, s)| {
            let names: Vec<_> = columns.keys().collect();
            serde_json::json!({"schema":s.nspname,"name":s.name,"columns":names})
        })
        .collect();
    let mut selected = vec![];
    for t in tables {
        // Merge repeated sources by real column, retaining direct uses even
        // when the same column is also reached through a view or partition.
        let mut columns = BTreeMap::new();
        for col in t.dependencies.into_iter().flatten() {
            columns.insert(col, (false, true));
        }
        for i in t.origins.into_iter().flatten() {
            let used = uses.get(i).ok_or(())?;
            if !used.values().any(|actual| *actual) {
                columns.insert(None, (false, false));
            }
            for (&name, &actual) in used {
                let (direct, referenced) = columns.entry(Some(name)).or_default();
                *direct |= actual && t.schema == sources[i].nspname && t.table == sources[i].name;
                *referenced |= actual;
            }
        }
        if selected.len() + columns.len() > 32768 {
            return Err(());
        }
        for (column, (direct, referenced)) in columns {
            let editable = referenced && column.is_some_and(|c| t.editable.contains(c));
            selected.push(serde_json::json!({"schema":t.schema,"table":t.table,"column":column,"direct":direct,"editable":editable}));
        }
    }
    resolved["targets"] = Value::Array(selected);
    resolved["used"] = Value::Array(used);
    resolved["exempt"] = Value::Array(exempt);
    resolved["excluded"] = Value::Array(excluded);
    Ok(())
}
