use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
struct Source<'a> {
    name: &'a str,
    nspname: &'a str,
    columns: Vec<&'a str>,
    /// Columns of PostgreSQL's own tables that can hold a value of any table.
    closed: Vec<&'a str>,
}

#[derive(Deserialize)]
struct Item<'a> {
    alias: Option<&'a str>,
    rename: Option<Vec<&'a str>>,
    source: Option<usize>,
    outputs: Option<Vec<&'a str>>,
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
}

// A merged key has already counted both inputs, and a derived output has
// already counted its expression. Neither needs a second origin.
type Column<'a> = (&'a str, Option<(usize, &'a str)>);
#[derive(Default)]
struct Row<'a> {
    columns: Vec<Column<'a>>,
    unknown: bool,
    labels: Vec<(&'a str, Option<&'a str>, Option<usize>)>,
}

type Uses<'a> = Vec<BTreeMap<&'a str, bool>>;

fn record<'a>(uses: &mut Uses<'a>, column: Column<'a>, direct: bool) {
    if let Some((id, name)) = column.1 {
        *uses[id].entry(name).or_default() |= direct;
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
) -> Option<Uses<'a>> {
    let mut uses = vec![BTreeMap::new(); sources.len()];
    let mut rows: Vec<Row> = Vec::new();
    for (id, item) in items.into_iter().enumerate() {
        let mut row = Row::default();
        if let Some(index) = item.source {
            let s = sources.get(index)?;
            row.columns = s
                .columns
                .iter()
                .map(|&name| (name, Some((index, name))))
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
                    record(&mut uses, one(side, key)?, true);
                }
                row.columns.push((key, None));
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
            row.columns = names.into_iter().map(|name| (name, None)).collect();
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
    'field: for f in fields {
        let direct = f.output != Some(true);
        let mut whole = None;
        let mut unknown = false;
        for level in f.scope {
            let mut found = None;
            for index in level {
                let row = rows.get(index)?;
                for &(label, schema, id) in &row.labels {
                    if Some(label) == f.qualifier && (f.schema.is_none() || schema == f.schema) {
                        let Some(id) = id else { continue 'field };
                        let owner = rows.get(id)?;
                        if let Some(name) = f.name {
                            if !owner.unknown {
                                record(&mut uses, one(owner, name)?, direct);
                            } else if !owner.columns.is_empty() {
                                return None;
                            }
                        } else {
                            for &c in &owner.columns {
                                record(&mut uses, c, direct);
                            }
                        }
                        continue 'field;
                    }
                    if Some(label) == f.name && whole.is_none() {
                        whole = Some(id);
                    }
                }
                if f.qualifier.is_some() {
                    continue;
                }
                if let Some(name) = f.name {
                    unknown |= row.unknown;
                    for &c in &row.columns {
                        if c.0 == name && found.replace(c).is_some() {
                            return None;
                        }
                    }
                } else {
                    for &c in &row.columns {
                        record(&mut uses, c, direct);
                    }
                }
            }
            if f.qualifier.is_none() && f.name.is_none() {
                continue 'field;
            }
            if let Some(c) = found {
                // An unnamed output may shadow a catalog column in this or an outer scope.
                if unknown && c.1.is_some() {
                    return None;
                }
                record(&mut uses, c, direct);
                continue 'field;
            }
        }
        if !direct || f.group == Some(true) {
            continue;
        }
        if f.qualifier.is_some() {
            return None;
        }
        // A bare name denotes a whole row only after column lookup, including outer scopes.
        if unknown && whole.is_none() {
            continue;
        }
        let Some(id) = whole? else { continue };
        for &c in &rows.get(id)?.columns {
            if unknown && c.1.is_some() {
                return None;
            }
            record(&mut uses, c, true);
        }
    }
    Some(uses)
}

#[derive(Deserialize)]
struct Table<'a> {
    schema: &'a str,
    table: &'a str,
    origins: Option<Vec<usize>>,
    dependencies: Option<Vec<Option<&'a str>>>,
    editable: BTreeSet<&'a str>,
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
    let uses = if incomplete || plan["tablesOnly"] == true {
        None
    } else {
        let sources = Vec::<Source>::deserialize(&resolved["sources"]).map_err(|_| ())?;
        bind(items, fields, &sources).map(|uses| (uses, sources))
    };
    let Some((uses, sources)) = uses else {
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
        let closed = sources.iter().any(|s| s["closed"] != serde_json::json!([]));
        resolved["unresolved"] = Value::Bool(incomplete || closed || !marked.is_empty());
        resolved["targets"] = Value::Array(marked);
        return Ok(());
    };
    // Such a value does not say which marked column it came from.
    let closed = uses
        .iter()
        .zip(&sources)
        .any(|(used, s)| s.closed.iter().any(|c| used.contains_key(c)));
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
    resolved["unresolved"] = Value::Bool(closed);
    resolved["targets"] = Value::Array(selected);
    Ok(())
}
