import { isDeepStrictEqual } from "node:util";
import type { AccessMode } from "@gatekeeper/shared";
import { validIdentifier } from "../../sql/src/pg/catalog.js";
import { classifyPg } from "../../sql/src/pg/classify.js";
import { readPg, scanPg } from "../../sql/src/pg/parse.js";
import { references } from "../../sql/src/pg/references.js";
import { list, type Node, node, strings } from "../../sql/src/pg/scope.js";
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

// The grammar cannot tell a JSON key from a value passed to a user overload.
// Parameterize both, even when the spelling looks like a column name.
// A name at an exempt place becomes a parameter too.
function mask(value: unknown, parameters: Map<number, Node>, exempt?: Places): void {
  if (Array.isArray(value)) {
    for (const child of value) mask(child, parameters, exempt);
    return;
  }
  if (!node(value)) return;
  if (value.ParamRef) throw Error();
  if (node(value.ColumnRef) && exempt?.has(value.ColumnRef.location)) {
    parameters.set(value.ColumnRef.location as number, value);
    return;
  }
  if (node(value.A_Const)) {
    const at = value.A_Const.location;
    // The grammar adds some constants itself, such as the 1 of FETCH FIRST ROW ONLY.
    if (at === -1) return;
    if (typeof at !== "number" || parameters.has(at)) throw Error();
    parameters.set(at, value);
    return;
  }
  for (const child of Object.values(value)) mask(child, parameters, exempt);
}

// Where names start in the statement, in UTF-8 bytes, as the permission plan gives them.
type Places = ReadonlySet<unknown>;

// The outputs that only hand over an exempt column under another name. The value is still that
// column, so the name has to go too, unless something else in the statement uses it.
function renamedOutputs(tree: unknown, exempt: Places) {
  const outputs = new Map<unknown, Node>();
  const used = new Set<unknown>();
  function walk(value: unknown): void {
    if (Array.isArray(value)) {
      for (const child of value) walk(child);
      return;
    }
    if (!node(value)) return;
    const { ColumnRef: column, ResTarget: target } = value;
    if (node(column) && !exempt.has(column.location))
      for (const name of strings(column.fields)) used.add(name);
    if (node(target) && target.name && node(target.val) && node(target.val.ColumnRef))
      outputs.set(target.val.ColumnRef.location, target);
    for (const child of Object.values(value)) walk(child);
  }
  walk(tree);
  for (const [at, { name }] of outputs) if (!exempt.has(at) || used.has(name)) outputs.delete(at);
  return outputs;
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
  // Positions of the arguments, or operands from the left, that have a type of their own.
  typed?: number[];
  // A projected call whose arguments say nothing about what it reads.
  hidden?: true;
};

// PostgreSQL can read a bare string or NULL as any type, one added to the database included.
// It gives each of these forms a type of its own. Any other form counts as a bare literal, a
// field of a row included: (ROW('x')).f1 still is one.
const typedForms = new Set([
  "ColumnRef",
  "FuncCall",
  "TypeCast",
  "A_Expr",
  "CaseExpr",
  "CoalesceExpr",
  "MinMaxExpr",
  "SubLink",
  "SQLValueFunction",
]);
function isTyped(value: unknown): boolean {
  if (!node(value)) return false;
  const constant = value.A_Const;
  if (node(constant)) return ["ival", "fval", "boolval", "bsval"].some((k) => k in constant);
  return typedForms.has(Object.keys(value)[0]);
}

const typedAt = (...values: unknown[]) => values.flatMap((v, i) => (isTyped(v) ? [i + 1] : []));

// Casts and expressions can wrap a hidden value. Only a source such as a column
// or a zero-argument call gives the model anything else to judge.
function visibleSource(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(visibleSource);
  if (!node(value)) return false;
  if (value.ColumnRef || value.SQLValueFunction) return true;
  if (node(value.FuncCall)) {
    const args = value.FuncCall.args;
    return !Array.isArray(args) || !args.length || visibleSource(args);
  }
  return Object.values(value).some(visibleSource);
}

// Raw grammar only. Even asking PostgreSQL to describe the proposed SQL can
// run a type input function. New expression forms need a dependency rule.
function dependencies(sql: string) {
  const unbound = new Set<Node>();
  const refs = new Map<string, Reference>();
  const columns: string[] = [];
  let scalar = false;
  function add(
    kind: Reference["kind"],
    name: unknown,
    schema?: unknown,
    args?: number,
    typed?: number[],
    hidden?: true,
  ) {
    if (typeof name !== "string" || (schema !== undefined && typeof schema !== "string"))
      throw Error();
    const ref = { kind, name, schema, args, typed, hidden };
    refs.set(JSON.stringify(ref), ref);
  }
  function qualified(
    kind: Reference["kind"],
    parts: unknown,
    args?: number,
    typed?: number[],
    hidden?: true,
  ) {
    if (!Array.isArray(parts) || !parts.length || parts.length > 2) throw Error();
    add(kind, parts.at(-1).String.sval, parts.at(-2)?.String.sval, args, typed, hidden);
  }
  function walk(value: unknown, key = "", shown = true): void {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, key, shown);
      return;
    }
    if (!node(value)) return;
    if (key === "A_Const") return;

    if (key === "RangeVar" || key === "relation" || key === "ColumnRef") unbound.add(value);
    if (key === "RangeVar" || key === "relation") {
      add("relation", value.relname, value.schemaname);
    }
    if (key === "FuncCall") {
      // PostgreSQL resolves a call only among routines that accept its argument count.
      // VARIADIC and WITHIN GROUP change that count, so they leave it out.
      const args = value.args ?? [];
      if (!Array.isArray(args)) throw Error();
      const count = value.func_variadic || value.agg_within_group ? undefined : args.length;
      qualified(
        "call",
        value.funcname,
        count,
        typedAt(...args),
        shown && args.length && !visibleSource(args) ? true : undefined,
      );
    }
    if (key === "TypeName" || key === "typeName") qualified("type", value.names);
    if (key === "A_Expr") {
      const typed = typedAt(value.lexpr, value.rexpr);
      // Each form of BETWEEN keeps its keyword as the operator name. PostgreSQL resolves it to
      // ordering comparisons. Any other name that is not an operator finds no candidate and waits.
      if (String(value.kind).includes("BETWEEN"))
        for (const name of ["<", "<=", ">", ">="])
          add("operator", name, undefined, undefined, typed);
      else qualified("operator", value.name, undefined, typed);
    }
    if (value.useOp) qualified("operator", value.useOp);
    // JOIN USING, simple CASE and IN (SELECT ...) imply equality. Joined columns, the value a
    // CASE tests and the output of a subquery always have a type.
    if (value.usingClause || value.isNatural) add("operator", "=", undefined, undefined, [1, 2]);
    if (key === "CaseExpr" && value.arg) add("operator", "=", undefined, undefined, [1]);
    const compared = isTyped(value.testexpr) ? [1, 2] : [2];
    if (value.operName) qualified("operator", value.operName, undefined, compared);
    else if (key === "SubLink" && value.testexpr)
      add("operator", "=", undefined, undefined, compared);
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
        if (part.String)
          add(
            "field",
            part.String.sval,
            undefined,
            1,
            typedAt(value.arg),
            shown && !visibleSource(value.arg) ? true : undefined,
          );
    }
    for (const [k, child] of Object.entries(value)) {
      if (k[0] >= "A" && k[0] <= "Z" && !grammar.has(k)) throw Error();
      // Only a projection can return a value. A step in FROM or WITH may feed it.
      const output =
        key === "SelectStmt" || ((key === "larg" || key === "rarg") && "op" in value)
          ? ["targetList", "valuesLists", "larg", "rarg", "fromClause", "withClause"].includes(k)
          : key === "FuncCall"
            ? k === "args"
            : k !== "quals";
      walk(child, k, shown && output);
    }
  }
  try {
    const read = readPg(sql);
    if (!read || read === "ambiguous" || read.tree.stmts?.length !== 1) return null;
    const statement = read.tree.stmts[0].stmt;
    if (!node(statement)) return null;
    walk(statement);
    for (const name of columns) add("field", name, undefined, scalar ? 1 : undefined, [1]);
    return { statement, refs: [...refs.values()], unbound };
  } catch {
    return null;
  }
}

export function postgresRoutines(sql: string): Reference[] | null {
  return dependencies(sql)?.refs ?? null;
}

export function postgresPermissions(sql: string) {
  const parsed = dependencies(sql);
  if (!parsed) return null;
  try {
    // The full grammar walk must agree that no relation or column was skipped.
    const plan = references(parsed.statement, parsed.unbound);
    if (!parsed.unbound.size) return plan;
  } catch {
    // The grammar walk still has the relation names for the review card.
  }
  const sources = parsed.refs.filter((ref) => ref.kind === "relation");
  if (sources.length > 16) return null;
  return { sources, items: [], fields: [], read: false, unresolved: true };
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

// The grammar stores some keywords as constants, such as the unit of an interval. Where it takes no
// parameter in their place, a second pass keeps the keyword. A literal never stays in the copy.
export function postgresInput(sql: string): ModelSql | null {
  return (rewrite(sql, false) ?? rewrite(sql, true))?.sql ?? null;
}

// Nodes that hold no more than tables, comparisons and what is already a parameter.
const inert = new Set([
  "SelectStmt",
  "ResTarget",
  "RangeVar",
  "RangeSubselect",
  "JoinExpr",
  "CommonTableExpr",
  "SubLink",
  "SortBy",
  "A_Expr",
  "BoolExpr",
  "BooleanTest",
  "NullTest",
  "ParamRef",
  "A_Const",
  "List",
  "String",
]);

// Whether anything is left to ask about. Only a statement made of the nodes above, whose every
// output is a bare parameter, proves that nothing is.
function remains(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(remains);
  if (!node(value)) return false;
  const target = value.ResTarget;
  if (node(target) && (target.name || !node(target.val) || !target.val.ParamRef)) return true;
  if (value.usingClause || value.isNatural) return true;
  return Object.entries(value).some(
    ([key, child]) => (key[0] >= "A" && key[0] <= "Z" && !inert.has(key)) || remains(child),
  );
}

// What a question is still about once the names at these places are settled. Null when nothing is
// left. Undefined when this cannot be proved, and the question then keeps the whole statement.
export function postgresRemainder(
  sql: string,
  places: readonly number[],
): ModelSql | null | undefined {
  const exempt = new Set(places);
  const copy = rewrite(sql, false, exempt) ?? rewrite(sql, true, exempt);
  if (!copy) return undefined;
  return remains(copy.tree) ? copy.sql : null;
}

function rewrite(sql: string, keepKeywords: boolean, exempt: Places = new Set()) {
  try {
    const parsed = readPg(sql);
    if (!parsed || parsed === "ambiguous") return null;
    const original = parsed.tree.stmts;
    if (original?.length !== 1 || !original[0].stmt) return null;
    const parameters = new Map<number, Node>();
    const outputs = renamedOutputs(original, exempt);
    mask(original, parameters, exempt);
    const columns = [...parameters.values()].filter((p) => p.ColumnRef);
    if (columns.length !== exempt.size) return null;

    // scanPg checks full coverage using UTF-8 byte offsets, including gaps.
    const tokens = scanPg(sql);
    if (!tokens) return null;
    const words: string[] = [];
    let offset = 0;
    let number = 0;
    let negative = false;
    let rest = 0;
    let renamed: Node | undefined;
    for (const { t, v, k } of tokens) {
      const start = offset;
      const parameter = parameters.get(start);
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
      if (rest) {
        rest--;
        continue;
      }
      // Inside parentheses the new name does not come next. It then stays in the text.
      if (renamed && v !== ")") {
        if (t === "word" && v.toLowerCase() === "as") continue;
        delete renamed.name;
        renamed = undefined;
        continue;
      }
      renamed = undefined;
      // PostgreSQL folds a leading minus into a numeric constant. Its
      // location points at the sign, but the scanner emits two tokens.
      const numeric = k === 260 || k === 266; // FCONST, ICONST
      const constant = node(parameter?.A_Const) ? parameter.A_Const : undefined;
      if (negative) {
        if (!numeric || parameter) return null;
        negative = false;
      } else if (keepKeywords && t === "word" && !numeric && (constant?.sval || constant?.ival)) {
        parameters.delete(start);
        words.push(v);
      } else if (parameter) {
        if (node(parameter.ColumnRef)) {
          rest = 2 * list(parameter.ColumnRef.fields).length - 2;
          renamed = outputs.get(start);
          delete parameter.ColumnRef;
        } else negative = v === "-";
        delete parameter.A_Const;
        parameter.ParamRef = { number: ++number };
        words.push(`$${number}`);
      } else if (t === "str" || numeric) return null;
      else words.push(v);
    }
    if (negative || rest || renamed || number !== parameters.size) return null;
    const copy = words.join(" ");
    const back = readPg(copy);
    if (
      !back ||
      back === "ambiguous" ||
      !isDeepStrictEqual(structure(original), structure(back.tree.stmts))
    )
      return null;
    return { sql: copy as ModelSql, tree: back.tree.stmts };
  } catch {
    return null;
  }
}
