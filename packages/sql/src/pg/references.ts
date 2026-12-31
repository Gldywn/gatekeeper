import { Incomplete, MAX_BLOCKS, MAX_DEPTH } from "../load-plan.js";
import { list, type Node, node, only, strings, withScope } from "./scope.js";

// A scope lists visible FROM items, nearest SELECT first. Joins keep their
// operands until the catalog supplies their names and physical column order.
type Scope = number[][];
// `copy` is the field an output hands over unchanged, null for anything else.
type Outputs = { name: string; copy: number | null }[] | null;
type Ctes = Map<string, Outputs>;
type Item = {
  alias?: string;
  rename?: string[];
  source?: number;
  outputs?: string[] | null;
  copies?: (number | null)[];
  left?: number;
  right?: number;
  keys?: string[];
  natural?: boolean;
  usingAlias?: string;
};
type Field = {
  scope: Scope;
  name?: string;
  qualifier?: string;
  schema?: string;
  output?: boolean;
  group?: boolean;
  // Where the name starts, in UTF-8 bytes. The parser leaves out a zero.
  at?: number;
  // The field behind the result alias a sort or a group can name.
  copy?: number;
};

// PostgreSQL expands a trailing star and ignores any alias on it.
function starred(value: unknown) {
  if (!node(value)) return false;
  const last = list(
    node(value.ColumnRef)
      ? value.ColumnRef.fields
      : node(value.A_Indirection)
        ? value.A_Indirection.indirection
        : null,
  ).at(-1);
  return node(last) && node(last.A_Star);
}

function renamed(outputs: Outputs, names: string[]) {
  return (
    outputs && [
      ...names.map((name, i) => ({ name, copy: outputs[i]?.copy ?? null })),
      ...outputs.slice(names.length),
    ]
  );
}

export function references(statement: Node, unbound: Set<Node>) {
  const sources: { name: string; schema?: string }[] = [];
  const items: Item[] = [];
  const fields: Field[] = [];
  const positions = new Map<unknown, number>();
  let blocks = 0;
  let keys = 0;
  let tablesOnly = false;
  let read =
    node(statement.SelectStmt) &&
    !statement.SelectStmt.intoClause &&
    !statement.SelectStmt.lockingClause;

  function expr(
    value: unknown,
    scope: Scope,
    ctes: Ctes,
    alias?: "output" | "group",
    copy?: number | null,
  ): void {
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
      positions.set(value.ColumnRef, fields.length);
      // The star of `TABLE x` is written nowhere, and the parser says so with -1.
      const at = Number(value.ColumnRef.location);
      fields.push({
        scope,
        name: names[parts.length - 1],
        qualifier: names[parts.length - 2],
        schema: names[parts.length - 3],
        at: at > 0 ? at : undefined,
        ...(alias && { [alias]: true, copy: copy ?? undefined }),
      });
      return;
    }
    // A relation outside a FROM item has no binding rule here.
    if (value.RangeVar || value.CommonTableExpr || value.relation) throw new Incomplete();
    for (const child of Object.values(value)) expr(child, scope, ctes);
  }

  function copied({ val }: Node) {
    return (node(val) ? positions.get(val.ColumnRef) : undefined) ?? null;
  }

  function output(item: Item, outputs: Outputs = null) {
    item.outputs = outputs?.map(({ name }) => name) ?? null;
    if (outputs) item.copies = outputs.map(({ copy }) => copy);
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
        output(item, ctes.get(name));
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
      output(item, query(body.subquery, body.lateral ? [prior, ...outer] : outer, ctes));
    } else if (kind === "RangeFunction") {
      expr(body, [prior, ...outer], ctes);
      item.outputs = null;
    } else throw new Incomplete();
    return items.push(item) - 1;
  }

  function query(value: unknown, outer: Scope, ctes: Ctes): Outputs {
    const wrapped = only(value);
    if (!wrapped) throw new Incomplete();
    if (wrapped[0] === "SelectStmt") return select(wrapped[1], outer, ctes);
    // RETURNING names are not inferred. Keep the write's sources for the card.
    tablesOnly ||= blocks > 0;
    read = false;
    const { relation, fromClause, usingClause, withClause, selectStmt, ...rest } = wrapped[1];
    const visible = withScope(withClause, ctes, null, (cte, scope) =>
      query(cte.ctequery, outer, scope),
    );
    const local: number[] = [];
    if (relation) local.push(from({ RangeVar: relation }, [], outer, new Map()));
    for (const item of [...list(fromClause), ...list(usingClause)])
      local.push(from(item, [...local], outer, visible));
    // INSERT's source SELECT cannot see the target row, but RETURNING can.
    expr(selectStmt, outer, visible);
    expr(rest, [local, ...outer], visible);
    tablesOnly ||= !!withClause || blocks > 1;
    return null;
  }

  function select(s: Node, outer: Scope, inherited: Ctes): Outputs {
    if (++blocks > MAX_BLOCKS || outer.length > MAX_DEPTH) throw new Incomplete();
    const { withClause, fromClause, larg, rarg, sortClause, distinctClause, groupClause, ...rest } =
      s;
    const ctes = withScope(withClause, inherited, null, (cte, visible) => {
      const outputs = query(cte.ctequery, outer, visible);
      return cte.search_clause || cte.cycle_clause
        ? null
        : renamed(outputs, strings(cte.aliascolnames));
    });
    const local: number[] = [];
    for (const value of list(fromClause)) local.push(from(value, [...local], outer, ctes));
    const scope = [local, ...outer];
    expr(rest, scope, ctes);
    const targets = list(s.targetList).map((t) =>
      node(t) && node(t.ResTarget) ? t.ResTarget : {},
    );
    // ORDER BY and DISTINCT ON prefer output aliases. Keep a namesake input
    // for enforcement, never for learning a correction.
    const aliases = new Map<unknown, number | null>();
    for (const t of targets)
      if (t.name && !starred(t.val)) aliases.set(t.name, aliases.has(t.name) ? null : copied(t));
    const groups = list(groupClause);
    for (const value of [
      ...groups,
      ...list(sortClause).map((v) => (node(v) && node(v.SortBy) ? v.SortBy.node : v)),
      ...list(distinctClause),
    ]) {
      const parts = node(value) && node(value.ColumnRef) ? strings(value.ColumnRef.fields) : [];
      // A set operation can only sort by an output name or position.
      const alias = parts.length === 1 && !starred(value) && (node(larg) || aliases.has(parts[0]));
      // GROUP BY looks for a local input before a result alias, never an outer input.
      const copy = node(larg) ? null : aliases.get(parts[0]);
      if (alias && groups.includes(value)) expr(value, [local], ctes, "group", copy);
      else expr(value, scope, ctes, alias ? "output" : undefined, copy);
    }
    if (node(larg) && node(rarg)) {
      const outputs = select(larg, outer, ctes);
      select(rarg, outer, ctes);
      // The other branch can bring another column under the same name.
      return outputs?.map(({ name }) => ({ name, copy: null })) ?? null;
    }
    const values = list(s.valuesLists);
    if (values.length) {
      const rows = values.map((row) => (node(row) && node(row.List) ? list(row.List.items) : []));
      if (rows.some((row) => row.some(starred))) return null;
      return rows[0].map((_, i) => ({ name: `column${i + 1}`, copy: null }));
    }
    // A star or an implicit expression name can hide an outer column.
    // The catalog binder treats that output list as unknown.
    const outputs: Outputs = [];
    for (const t of targets) {
      if (starred(t.val)) return null;
      if (typeof t.name === "string") outputs.push({ name: t.name, copy: copied(t) });
      else {
        const parts = node(t.val) && node(t.val.ColumnRef) ? list(t.val.ColumnRef.fields) : [];
        const names = strings(parts);
        if (!names.length || names.length !== parts.length) return null;
        outputs.push({ name: names.at(-1)!, copy: copied(t) });
      }
    }
    return outputs;
  }

  query(statement, [], new Map());
  if (sources.length > 16 || fields.length + keys > 256 || items.length > 256)
    throw new Incomplete();
  return {
    sources,
    items,
    fields,
    read,
    unresolved: false,
    ...(tablesOnly ? { tablesOnly: true } : {}),
  };
}
