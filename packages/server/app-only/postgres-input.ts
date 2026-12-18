import { isDeepStrictEqual } from "node:util";
import { readPg, scanPg } from "../../plugin/src/sql/pg/parse.js";
import type { ModelSql } from "./decision-input.js";

type Node = Record<string, unknown>;
function node(value: unknown): value is Node {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The grammar cannot tell a JSON key from a value passed to a user overload.
// Parameterize both, even when the spelling looks like a column name.
function mask(value: unknown, parameters: Map<number, Node>): void {
  if (Array.isArray(value)) {
    for (const child of value) mask(child, parameters);
    return;
  }
  if (!node(value)) return;
  if (value.ParamRef) throw Error();
  if (node(value.A_Const)) {
    const at = value.A_Const.location;
    if (typeof at !== "number" || parameters.has(at)) throw Error();
    parameters.set(at, value);
    return;
  }
  for (const child of Object.values(value)) mask(child, parameters);
}

function structure(tree: unknown): unknown {
  return JSON.parse(
    JSON.stringify(tree, (key, value) =>
      /^(location|stmt_location|stmt_len|list_start|list_end|rexpr_list_start|rexpr_list_end)$/.test(
        key,
      )
        ? undefined
        : value,
    ),
  );
}

type Reference = {
  kind: "call" | "operator" | "type" | "relation" | "field";
  name: string;
  schema?: string;
};

// Raw grammar only. Even asking PostgreSQL to describe the proposed SQL can
// run a type input function. New expression forms need a dependency rule.
export function postgresRoutines(sql: string): Reference[] | null {
  const refs = new Map<string, Reference>();
  function add(kind: Reference["kind"], name: unknown, schema?: unknown) {
    if (typeof name !== "string" || (schema !== undefined && typeof schema !== "string"))
      throw Error();
    const ref = { kind, name, schema };
    refs.set(JSON.stringify(ref), ref);
  }
  function qualified(kind: Reference["kind"], parts: unknown) {
    if (!Array.isArray(parts) || !parts.length || parts.length > 2) throw Error();
    add(kind, parts.at(-1).String.sval, parts.at(-2)?.String.sval);
  }
  function walk(value: unknown, key = ""): void {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, key);
      return;
    }
    if (!node(value)) return;
    if (key === "A_Const") return;
    if (key === "RangeVar" || key === "relation") {
      add("relation", value.relname, value.schemaname);
    }
    if (key === "FuncCall") qualified("call", value.funcname);
    if (key === "TypeName" || key === "typeName") qualified("type", value.names);
    if (key === "A_Expr") qualified("operator", value.name);
    if (value.useOp) qualified("operator", value.useOp);
    if (value.operName) qualified("operator", value.operName);
    // JOIN USING, simple CASE and IN (SELECT ...) imply equality.
    if (
      value.usingClause ||
      value.isNatural ||
      (key === "CaseExpr" && value.arg) ||
      (key === "SubLink" && value.testexpr && !value.operName)
    )
      add("operator", "=");
    // PostgreSQL may resolve a missing field of a composite as a routine.
    if (key === "ColumnRef" && Array.isArray(value.fields) && value.fields.length > 1) {
      const field = value.fields.at(-1).String;
      if (field) add("field", field.sval);
    }
    if (key === "A_Indirection" && Array.isArray(value.indirection)) {
      for (const part of value.indirection) if (part.String) add("field", part.String.sval);
    }
    for (const [k, child] of Object.entries(value)) {
      if (k[0] >= "A" && k[0] <= "Z" && !grammar.has(k)) throw Error();
      walk(child, k);
    }
  }
  try {
    const read = readPg(sql);
    if (!read || read === "ambiguous" || read.tree.stmts?.length !== 1) return null;
    walk(read.tree.stmts[0].stmt);
    return [...refs.values()];
  } catch {
    return null;
  }
}

// Node tags in the raw tree. Unrecognised nodes can hide a call (for
// example a table sampling method), so they cannot prove an empty set.
const grammar = new Set([
  "SelectStmt",
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
  "ResTarget",
  "RangeVar",
  "RangeSubselect",
  "RangeFunction",
  "JoinExpr",
  "CommonTableExpr",
  "SubLink",
  "SortBy",
  "WindowDef",
  "LockingClause",
  "FuncCall",
  "NamedArgExpr",
  "TypeCast",
  "TypeName",
  "ColumnDef",
  "CollateClause",
  "ColumnRef",
  "A_Star",
  "A_Const",
  "A_Expr",
  "A_ArrayExpr",
  "A_Indirection",
  "A_Indices",
  "BoolExpr",
  "BooleanTest",
  "NullTest",
  "CaseExpr",
  "CaseWhen",
  "CoalesceExpr",
  "MinMaxExpr",
  "RowExpr",
  "GroupingFunc",
  "GroupingSet",
  "SQLValueFunction",
  "List",
  "String",
  "Integer",
]);

export function postgresInput(sql: string): ModelSql | null {
  try {
    const parsed = readPg(sql);
    if (!parsed || parsed === "ambiguous") return null;
    const original = parsed.tree.stmts;
    if (original?.length !== 1 || !original[0].stmt) return null;
    const parameters = new Map<number, Node>();
    mask(original, parameters);

    // scanPg checks full coverage using UTF-8 byte offsets, including gaps.
    const tokens = scanPg(sql);
    if (!tokens) return null;
    const words: string[] = [];
    let offset = 0;
    let number = 0;
    let negative = false;
    for (const { t, v, k } of tokens) {
      const parameter = parameters.get(offset);
      offset += Buffer.byteLength(v);
      if (t === "ws" || t === "comment") continue;
      // PostgreSQL folds a leading minus into a numeric constant. Its
      // location points at the sign, but the scanner emits two tokens.
      const numeric = k === 260 || k === 266; // FCONST, ICONST
      if (negative) {
        if (!numeric || parameter) return null;
        negative = false;
      } else if (parameter) {
        negative = v === "-";
        delete parameter.A_Const;
        parameter.ParamRef = { number: ++number };
        words.push(`$${number}`);
      } else if (t === "str" || numeric) return null;
      else words.push(v);
    }
    if (negative || number !== parameters.size) return null;
    const copy = words.join(" ");
    const back = readPg(copy);
    if (
      !back ||
      back === "ambiguous" ||
      !isDeepStrictEqual(structure(original), structure(back.tree.stmts))
    )
      return null;
    return copy as ModelSql;
  } catch {
    return null;
  }
}
