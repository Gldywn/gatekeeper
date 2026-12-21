import { isDeepStrictEqual } from "node:util";
import type { AccessMode } from "@gatekeeper/shared";
import { validIdentifier } from "../../sql/src/pg/catalog.js";
import { classifyPg } from "../../sql/src/pg/classify.js";
import { readPg, scanPg } from "../../sql/src/pg/parse.js";
import { hasHidden } from "../../sql/src/sanitize.js";
import type { ModelSql } from "./decision-input.js";

export type Verdict = AccessMode | "unknown" | "blocked";

// A statement the grammar cannot read, or read while it is unavailable, stays unknown and is
// never blocked: the scanner at submission and PostgreSQL's extended protocol still keep it to
// one statement. Only the classifier's own verdict blocks.
export function postgresVerdict(sql: string): Verdict {
  const verdict = classifyPg(sql);
  return !verdict ? "unknown" : verdict.blocked ? "blocked" : verdict.class;
}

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
  args?: number;
};

// Raw grammar only. Even asking PostgreSQL to describe the proposed SQL can
// run a type input function. New expression forms need a dependency rule.
export function postgresRoutines(
  sql: string,
  visit?: (key: string, value: Node, joins?: number[], join?: number) => void,
): Reference[] | null {
  const refs = new Map<string, Reference>();
  const columns: string[] = [];
  let scalar = false;
  let joinId = 0;
  function add(kind: Reference["kind"], name: unknown, schema?: unknown, args?: number) {
    if (typeof name !== "string" || (schema !== undefined && typeof schema !== "string"))
      throw Error();
    const ref = { kind, name, schema, args };
    refs.set(JSON.stringify(ref), ref);
  }
  function qualified(kind: Reference["kind"], parts: unknown, args?: number) {
    if (!Array.isArray(parts) || !parts.length || parts.length > 2) throw Error();
    add(kind, parts.at(-1).String.sval, parts.at(-2)?.String.sval, args);
  }
  function walk(value: unknown, key = "", joins?: number[]): void {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, key, joins);
      return;
    }
    if (!node(value)) return;
    if (key === "A_Const") return;
    const join =
      visit && key === "JoinExpr" && Array.isArray(value.usingClause) ? ++joinId : undefined;
    visit?.(key, value, joins, join);
    if (key === "RangeVar" || key === "relation") {
      add("relation", value.relname, value.schemaname);
    }
    if (key === "FuncCall") {
      // PostgreSQL resolves a call only among routines that accept its argument count.
      // VARIADIC and WITHIN GROUP change that count, so they keep every candidate.
      const args = value.args ?? [];
      if (!Array.isArray(args)) throw Error();
      const count = value.func_variadic || value.agg_within_group ? undefined : args.length;
      qualified("call", value.funcname, count);
    }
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
    // PostgreSQL resolves a missing field as a routine taking the base value. A qualified
    // column's base is a row, unless a function in FROM yields a scalar one.
    if (key === "ColumnRef" && Array.isArray(value.fields) && value.fields.length > 1) {
      const field = value.fields.at(-1).String;
      if (field) columns.push(field.sval);
    }
    if (key === "RangeFunction") scalar = true;
    // Any expression can be the base of an indirection.
    if (key === "A_Indirection" && Array.isArray(value.indirection)) {
      for (const part of value.indirection)
        if (part.String) add("field", part.String.sval, undefined, 1);
    }
    for (const [k, child] of Object.entries(value)) {
      if (k[0] >= "A" && k[0] <= "Z" && !grammar.has(k)) throw Error();
      // Positive IDs denote left operands and negative IDs right operands.
      // The scope travels without repeating the key names on each source.
      const branch =
        join && (k === "larg" || k === "rarg")
          ? [...(joins ?? []), k === "larg" ? join : -join]
          : joins;
      walk(child, k, branch);
    }
  }
  try {
    const read = readPg(sql);
    if (!read || read === "ambiguous" || read.tree.stmts?.length !== 1) return null;
    walk(read.tree.stmts[0].stmt);
    for (const name of columns) add("field", name, undefined, scalar ? 1 : undefined);
    return [...refs.values()];
  } catch {
    return null;
  }
}

// ColumnRef occurs in predicates and join conditions as well as result expressions.
// The flat namespace below cannot establish lineage through another query scope.
export function postgresPermissions(sql: string) {
  const sources: { name: string; schema?: string; alias?: string; joins?: number[] }[] = [];
  const fields: {
    name?: string;
    qualifier?: string;
    schema?: string;
    using?: number;
    lhs?: number;
    rhs?: number;
    output?: boolean;
  }[] = [];
  const outputs = new Set<Node>();
  let unresolved = false;
  let selects = 0;
  let read = false;
  const refs = postgresRoutines(sql, (key, value, joins, join) => {
    if (!key && node(value.SelectStmt)) {
      const select = value.SelectStmt;
      read = !select.intoClause && !select.lockingClause;
      // Bare ORDER BY and DISTINCT ON names prefer a result alias. Their
      // source expressions are already covered by the select list.
      const targets = Array.isArray(select.targetList) ? select.targetList : [];
      const aliases = new Set(targets.map((t) => t.ResTarget?.name).filter(Boolean));
      const sort = Array.isArray(select.sortClause) ? select.sortClause : [];
      const distinct = Array.isArray(select.distinctClause) ? select.distinctClause : [];
      for (const expr of [...sort.map((s) => s.SortBy?.node), ...distinct]) {
        const ref = expr?.ColumnRef;
        if (ref?.fields?.length === 1 && aliases.has(ref.fields[0].String?.sval)) outputs.add(ref);
      }
    }
    // Set operations contain unwrapped SELECTs in larg and rarg.
    if (key === "SelectStmt" && (++selects > 1 || value.larg || value.rarg)) unresolved = true;
    if (
      key === "RangeSubselect" ||
      key === "CommonTableExpr" ||
      key === "RangeFunction" ||
      value.isNatural ||
      value.join_using_alias ||
      (key === "JoinExpr" && value.alias)
    )
      unresolved = true;
    if (key === "RangeVar" || key === "relation") {
      const alias = node(value.alias) ? value.alias : undefined;
      if (value.catalogname || alias?.colnames) unresolved = true;
      sources.push({
        name: value.relname as string,
        schema: value.schemaname as string | undefined,
        alias: alias?.aliasname as string | undefined,
        joins,
      });
    }
    if (key === "ColumnRef") {
      if (!Array.isArray(value.fields) || value.fields.length > 3 || !value.fields.length)
        throw Error();
      const parts = value.fields;
      const last = parts.at(-1);
      fields.push({
        name: last.A_Star ? undefined : last.String.sval,
        qualifier: parts.at(-2)?.String.sval,
        schema: parts.at(-3)?.String.sval,
        output: outputs.has(value) || undefined,
      });
    }
    if (join && Array.isArray(value.usingClause)) {
      if (fields.length + value.usingClause.length > 256) throw Error();
      const keys = new Set(value.usingClause.map((field) => field.String.sval));
      if (keys.size !== value.usingClause.length) unresolved = true;
      for (const name of keys) {
        // Each side must expose one output with this name. A nested
        // USING combines two inputs into one, so expect one extra match.
        for (const outer of fields) {
          if (!outer.using || outer.name !== name) continue;
          if (joins?.includes(outer.using)) outer.lhs = (outer.lhs ?? 1) + 1;
          if (joins?.includes(-outer.using)) outer.rhs = (outer.rhs ?? 1) + 1;
        }
        fields.push({ name, using: join });
      }
    }
  });
  if (!refs || sources.length > 16 || fields.length > 256) return null;
  return { sources, fields, unresolved, read };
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
      // Both parses decode Unicode escapes and truncate long names identically.
      // Comparing their trees cannot detect either change to the written name.
      if (k === 259) return null; // UIDENT
      if (k === 258) {
        const name = t === "name" ? v.slice(1, -1).replaceAll('""', '"') : v;
        if (!validIdentifier(name) || hasHidden(name) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name))
          return null;
      }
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
