import { readPg } from "./parse.js";
import { list, node, only, strings } from "./scope.js";

// The values a CHECK constraint lists, from the definition PostgreSQL writes back for it. Null for
// anything but a plain list of constants, because a part of the rule would read as all of it.
// The catalog says which columns a CHECK reads: pass only those that read a single one.
export function checkValuesPg(definition: string): string[] | null {
  const read = readPg(`ALTER TABLE t ADD ${definition}`);
  if (!read || read === "ambiguous") return null;
  const statement = only(read.tree.stmts?.[0]?.stmt)?.[1];
  const command = only(list(statement?.cmds)[0])?.[1];
  const values = listed(only(command?.def)?.[1].raw_expr);
  // A single value is no choice. It can name the one customer whose rows a table holds.
  return values && new Set(values).size > 1 ? values : null;
}

function listed(expr: unknown): string[] | null {
  const [kind, body] = only(expr) ?? [];
  if (kind === "BoolExpr" && body?.boolop === "OR_EXPR") return all(list(body.args).map(listed));
  // The host reads definitions with only pg_catalog in the search path, so an operator added to
  // the database comes with its schema.
  if (kind !== "A_Expr" || !body || strings(body.name).join(".") !== "=" || !column(body.lexpr))
    return null;
  if (body.kind === "AEXPR_OP") return constant(body.rexpr);
  const array = only(uncast(body.rexpr));
  return body.kind === "AEXPR_OP_ANY" && array?.[0] === "A_ArrayExpr"
    ? all(list(array[1].elements).map(constant))
    : null;
}

// PostgreSQL compares a varchar as text, which keeps every value. Another cast can merge several.
function column(expr: unknown): boolean {
  const [kind, body] = only(expr) ?? [];
  if (kind === "TypeCast" && node(body?.typeName) && strings(body.typeName.names).join() === "text")
    return only(body.arg)?.[0] === "ColumnRef";
  return kind === "ColumnRef";
}

// A CHECK that lists NULL accepts any value, so NULL is no constant here.
function constant(expr: unknown): string[] | null {
  const value = only(uncast(expr));
  if (value?.[0] !== "A_Const") return null;
  const { sval, ival, fval } = value[1];
  // protobuf drops an empty string and a zero.
  if (node(sval)) return [String(sval.sval ?? "")];
  if (node(ival)) return [String(ival.ival ?? 0)];
  return node(fval) ? [String(fval.fval)] : null;
}

function uncast(expr: unknown): unknown {
  return node(expr) && node(expr.TypeCast) ? uncast(expr.TypeCast.arg) : expr;
}

function all(lists: (string[] | null)[]): string[] | null {
  return lists.every((values) => values !== null) ? lists.flat() : null;
}
