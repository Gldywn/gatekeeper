import { dedupeRefs, formatRef, type Receipt, type TableOps, type TableRef } from "../schema";
import { type PgText, readPg } from "./parse";

type Node = Record<string, unknown>;
interface RangeVar extends Node {
  relname: string;
  schemaname?: string;
  location?: number;
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Every object of the tree with the key it hangs under: libpg_query wraps a node in its type
// name ({ RangeVar: {...} }) except where the field's type is fixed (InsertStmt.relation).
function walk(node: unknown, visit: (value: Node, key: string) => void, key = ""): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, key);
    return;
  }
  if (!isNode(node)) return;
  visit(node, key);
  for (const [k, v] of Object.entries(node)) walk(v, visit, k);
}

function text(sql: string): PgText | null {
  const read = readPg(sql);
  return read === "ambiguous" ? null : read;
}

function stmtsOf(read: PgText): Node[] {
  return (read.tree.stmts ?? []).map((s) => (s.stmt ?? {}) as Node);
}

// PostgreSQL also accepts "?column?" as a real name. Only replace a default
// label when each target lines up with one field and cannot inherit a name.
export function unnamedPg(sql: string, names: string[]) {
  const unnamed = new Set<number>();
  if (!names.includes("?column?")) return unnamed;
  const read = text(sql);
  if (!read) return unnamed;
  const statements = stmtsOf(read);
  const select = statements[0]?.SelectStmt;
  if (statements.length !== 1 || !isNode(select)) return unnamed;
  const targets = select.targetList;
  if (!Array.isArray(targets) || targets.length !== names.length) return unnamed;
  let expanded = false;
  walk(targets, (_, key) => {
    if (key === "A_Star") expanded = true;
  });
  if (!expanded)
    targets.forEach((item, index) => {
      const target = isNode(item) ? item.ResTarget : null;
      if (names[index] !== "?column?" || !isNode(target) || target.name || !isNode(target.val))
        return;
      if (target.val.A_Const || target.val.A_Expr) unnamed.add(index);
    });
  return unnamed;
}

function strings(list: unknown): string[] {
  return Array.isArray(list)
    ? list.flatMap((item) => {
        const sval = isNode(item) && isNode(item.String) ? item.String.sval : undefined;
        return typeof sval === "string" ? [sval] : [];
      })
    : [];
}

function ref(rv: RangeVar): TableRef {
  return { schema: rv.schemaname ?? null, name: rv.relname };
}

function byLocation(a: RangeVar, b: RangeVar): number {
  return (a.location ?? 0) - (b.location ?? 0);
}

// A CTE is named like a table but is not one, only where PostgreSQL makes it visible: the whole
// statement, and in a CTE body only the earlier ones (all of them under RECURSIVE).
function cteReferences(read: PgText): Set<Node> {
  const refs = new Set<Node>();
  const visit = (node: unknown, ctes: ReadonlySet<string>): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, ctes);
      return;
    }
    if (!isNode(node)) return;
    const rv = node.RangeVar;
    if (isNode(rv) && !rv.schemaname && typeof rv.relname === "string" && ctes.has(rv.relname))
      refs.add(rv);
    const clause = isNode(node.withClause) ? node.withClause : null;
    const defined = clause && Array.isArray(clause.ctes) ? clause.ctes : [];
    const names = defined.map((c) => {
      const name = isNode(c) && isNode(c.CommonTableExpr) ? c.CommonTableExpr.ctename : null;
      return typeof name === "string" ? name : "";
    });
    const all = new Set([...ctes, ...names]);
    for (const [i, cte] of defined.entries())
      visit(cte, clause?.recursive === true ? all : new Set([...ctes, ...names.slice(0, i)]));
    for (const [key, value] of Object.entries(node)) if (key !== "withClause") visit(value, all);
  };
  visit(read.tree, new Set());
  return refs;
}

interface Relations {
  reads: RangeVar[];
  writes: { rv: RangeVar; op: string }[];
  created: Set<RangeVar>;
}

const DML: Record<string, string> = {
  InsertStmt: "insert",
  UpdateStmt: "update",
  DeleteStmt: "delete",
  MergeStmt: "merge",
};
const DROPPED = new Set(["OBJECT_TABLE", "OBJECT_VIEW", "OBJECT_MATVIEW", "OBJECT_FOREIGN_TABLE"]);

// The relations a statement writes (with the operation) and reads, in source order. Created
// relations do not exist yet, so they are writes and never tables to look columns up in.
function relations(read: PgText): Relations {
  const ctes = cteReferences(read);
  const writes: Relations["writes"] = [];
  const created = new Set<RangeVar>();
  const targets = new Set<Node>();
  const write = (rv: unknown, op: string, creates = false) => {
    if (!isNode(rv) || typeof rv.relname !== "string") return;
    writes.push({ rv: rv as RangeVar, op });
    targets.add(rv);
    if (creates) created.add(rv as RangeVar);
  };
  const all: RangeVar[] = [];
  walk(read.tree, (n, key) => {
    if (key in DML) write(n.relation, DML[key]);
    else if (key === "intoClause" || key === "into") write(n.rel, "create", true);
    else if (key === "ViewStmt") write(n.view, "create", true);
    else if (key === "CreateStmt") write(n.relation, "create", true);
    else if (key === "AlterTableStmt") write(n.relation, "alter");
    else if (key === "TruncateStmt" && Array.isArray(n.relations))
      for (const item of n.relations) write(isNode(item) ? item.RangeVar : null, "truncate");
    else if (key === "DropStmt" && DROPPED.has(String(n.removeType)) && Array.isArray(n.objects))
      for (const object of n.objects) {
        const names = strings(isNode(object) && isNode(object.List) ? object.List.items : null);
        const relname = names.at(-1);
        if (relname) write({ relname, schemaname: names.at(-2) }, "drop");
      }
    if (key === "RangeVar" && typeof n.relname === "string") all.push(n as RangeVar);
  });
  const reads = all.filter((rv) => !targets.has(rv) && !ctes.has(rv));
  writes.sort((a, b) => byLocation(a.rv, b.rv));
  return { reads: reads.sort(byLocation), writes, created };
}

// Every table the statement reads or writes, in source order, except the ones it creates.
export function tablesPg(sql: string): TableRef[] | null {
  const read = text(sql);
  if (!read) return null;
  const { reads, writes, created } = relations(read);
  return dedupeRefs(
    [...reads, ...writes.map((w) => w.rv).filter((rv) => !created.has(rv))]
      .sort(byLocation)
      .map(ref),
  );
}

export function tableOpsPg(sql: string): TableOps | null {
  const read = text(sql);
  if (!read || !stmtsOf(read).every(modelled)) return null;
  const { reads, writes } = relations(read);
  return {
    writes: dedupeRefs(writes.map((w) => ref(w.rv))).map(formatRef),
    reads: dedupeRefs(reads.map(ref)).map(formatRef),
    writeOp: writes[0]?.op ?? null,
  };
}

const MODELLED = new Set([
  "SelectStmt",
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
  "CreateTableAsStmt",
  "ViewStmt",
  "CreateStmt",
  "AlterTableStmt",
  "TruncateStmt",
  "DropStmt",
]);

function modelled(stmt: Node): boolean {
  return Object.keys(stmt).every((kind) => MODELLED.has(kind));
}

const RECEIPT: Record<string, string> = {
  SelectStmt: "SELECT",
  InsertStmt: "INSERT",
  UpdateStmt: "UPDATE",
  DeleteStmt: "DELETE",
  DropStmt: "DROP",
  TruncateStmt: "TRUNCATE",
};

// The one operation a simple statement performs and the tables it names. Anything the parse
// cannot vouch for (several statements, a CTE, SELECT ... INTO, MERGE, a call, several
// targets) gets null, and the receipt stays generic.
export function receiptPg(sql: string): Receipt | null {
  const read = text(sql);
  const stmts = read ? stmtsOf(read) : [];
  if (stmts.length !== 1) return null;
  const [kind, body] = Object.entries(stmts[0])[0] ?? [];
  if (kind === "IndexStmt") return { op: "CREATE INDEX", tables: [] };
  const op = RECEIPT[kind];
  if (!op || !isNode(body) || body.withClause) return null;
  const ops = tableOpsPg(sql);
  if (!ops) return null;
  if (op === "SELECT")
    return ops.writes.length || !ops.reads.length ? null : { op, tables: ops.reads };
  if (ops.writes.length !== 1 || ops.writeOp !== op.toLowerCase()) return null;
  return { op, tables: ops.writes };
}
