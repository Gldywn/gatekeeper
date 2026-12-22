import { Incomplete, MAX_BLOCKS, MAX_DEPTH } from "../load-plan.js";
import { list, type Node, node, only, strings, withScope } from "./scope.js";

// A scope lists visible FROM items, nearest SELECT first. Joins keep their
// operands until the catalog supplies their names and physical column order.
type Scope = number[][];
type Outputs = string[] | null;
type Ctes = Map<string, Outputs>;
type Item = {
  alias?: string;
  rename?: string[];
  source?: number;
  outputs?: Outputs;
  left?: number;
  right?: number;
  keys?: string[];
  natural?: boolean;
  usingAlias?: string;
};
type Field = { scope: Scope; name?: string; qualifier?: string; schema?: string; output?: boolean };

function renamed(outputs: Outputs, names: string[]) {
  return outputs && [...names, ...outputs.slice(names.length)];
}

export function references(statement: Node, unbound: Set<Node>) {
  const sources: { name: string; schema?: string }[] = [];
  const items: Item[] = [];
  const fields: Field[] = [];
  let blocks = 0;
  let keys = 0;
  let unresolved = false;
  const read =
    node(statement.SelectStmt) &&
    !statement.SelectStmt.intoClause &&
    !statement.SelectStmt.lockingClause;

  function expr(value: unknown, scope: Scope, ctes: Ctes, output = false): void {
    if (Array.isArray(value)) {
      for (const part of value) expr(part, scope, ctes);
      return;
    }
    if (!node(value)) return;
    if (node(value.SelectStmt)) {
      select(value.SelectStmt, scope, ctes);
      return;
    }
    if (node(value.ColumnRef)) {
      unbound.delete(value.ColumnRef);
      const parts = list(value.ColumnRef.fields);
      const names = strings(parts);
      const last = parts.at(-1);
      const star = node(last) && node(last.A_Star);
      if (!parts.length || parts.length > 3 || names.length !== parts.length - Number(star))
        throw new Incomplete();
      fields.push({
        scope,
        name: names[parts.length - 1],
        qualifier: names[parts.length - 2],
        schema: names[parts.length - 3],
        output: output || undefined,
      });
      return;
    }
    // A relation outside a FROM item has no binding rule here.
    if (value.RangeVar || value.CommonTableExpr || value.relation) throw new Incomplete();
    for (const child of Object.values(value)) expr(child, scope, ctes);
  }

  function from(value: unknown, prior: number[], outer: Scope, ctes: Ctes): number {
    const wrapped = only(value);
    if (!wrapped) throw new Incomplete();
    const [kind, body] = wrapped;
    const alias = node(body.alias) ? body.alias : undefined;
    const item: Item = {
      alias: alias?.aliasname as string | undefined,
      rename: alias && strings(alias.colnames),
    };
    if (kind === "RangeVar") {
      unbound.delete(body);
      const name = body.relname as string;
      const schema = body.schemaname as string | undefined;
      if (body.catalogname) throw new Incomplete();
      if (!schema && ctes.has(name)) {
        item.outputs = ctes.get(name);
        item.alias ??= name;
      } else item.source = sources.push({ name, schema }) - 1;
    } else if (kind === "JoinExpr") {
      item.left = from(body.larg, prior, outer, ctes);
      item.right = from(body.rarg, [...prior, item.left], outer, ctes);
      item.keys = strings(body.usingClause);
      keys += item.keys.length;
      item.natural = body.isNatural === true;
      if (node(body.join_using_alias)) item.usingAlias = body.join_using_alias.aliasname as string;
      expr(body.quals, [[item.left, item.right], ...outer], ctes);
    } else if (kind === "RangeSubselect") {
      item.outputs = query(body.subquery, body.lateral ? [prior, ...outer] : outer, ctes);
    } else if (kind === "RangeFunction") {
      expr(body, [prior, ...outer], ctes);
      item.outputs = null;
    } else throw new Incomplete();
    return items.push(item) - 1;
  }

  function query(value: unknown, outer: Scope, ctes: Ctes): Outputs {
    if (!node(value) || !node(value.SelectStmt)) throw new Incomplete();
    return select(value.SelectStmt, outer, ctes);
  }

  function select(s: Node, outer: Scope, inherited: Ctes): Outputs {
    if (++blocks > MAX_BLOCKS || outer.length > MAX_DEPTH) throw new Incomplete();
    const { withClause, fromClause, larg, rarg, sortClause, distinctClause, ...rest } = s;
    const ctes = withScope(withClause, inherited, null, (cte, visible) =>
      renamed(query(cte.ctequery, outer, visible), strings(cte.aliascolnames)),
    );
    const local: number[] = [];
    for (const value of list(fromClause)) local.push(from(value, [...local], outer, ctes));
    const scope = [local, ...outer];
    expr(rest, scope, ctes);
    const targets = list(s.targetList).map((t) =>
      node(t) && node(t.ResTarget) ? t.ResTarget : {},
    );
    // ORDER BY and DISTINCT ON prefer output aliases. Keep a namesake input
    // for enforcement, never for learning a correction.
    const aliases = new Set(targets.map((t) => t.name).filter(Boolean));
    for (const value of [
      ...list(sortClause).map((v) => (node(v) && node(v.SortBy) ? v.SortBy.node : v)),
      ...list(distinctClause),
    ]) {
      const parts = node(value) && node(value.ColumnRef) ? strings(value.ColumnRef.fields) : [];
      // A set operation can only sort by an output name or position.
      expr(value, scope, ctes, parts.length === 1 && (node(larg) || aliases.has(parts[0])));
    }
    if (node(larg) && node(rarg)) {
      const outputs = select(larg, outer, ctes);
      select(rarg, outer, ctes);
      return outputs;
    }
    const row = list(s.valuesLists)[0];
    if (node(row) && node(row.List)) return list(row.List.items).map((_, i) => `column${i + 1}`);
    // A star or an implicit expression name can hide an outer column.
    // The catalog binder treats that output list as unknown.
    const outputs: string[] = [];
    for (const t of targets) {
      if (typeof t.name === "string") outputs.push(t.name);
      else {
        const parts = node(t.val) && node(t.val.ColumnRef) ? list(t.val.ColumnRef.fields) : [];
        const names = strings(parts);
        if (!names.length || names.length !== parts.length) return null;
        outputs.push(names.at(-1)!);
      }
    }
    return outputs;
  }

  if (read) query(statement, [], new Map());
  else {
    // Writes can display hits, but never offer corrections or run automatically.
    const wrapped = only(statement);
    if (!wrapped) throw new Incomplete();
    const { relation, fromClause, usingClause, withClause, ...rest } = wrapped[1];
    const ctes = new Map<string, Outputs>();
    const local: number[] = [];
    for (const value of [
      ...(relation ? [{ RangeVar: relation }] : []),
      ...list(fromClause),
      ...list(usingClause),
    ])
      local.push(from(value, [...local], [], ctes));
    expr(rest, [local], ctes);
    unresolved = !!withClause || blocks > 1;
  }
  if (sources.length > 16 || fields.length + keys > 256 || items.length > 256)
    throw new Incomplete();
  return { sources, items, fields, read, unresolved };
}
