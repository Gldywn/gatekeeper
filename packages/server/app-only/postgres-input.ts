import { isDeepStrictEqual } from "node:util";
import { classifyPg } from "../../plugin/src/sql/pg/classify.js";
import { ordinaryBackslash, readPg, scanPg } from "../../plugin/src/sql/pg/parse.js";
import { sensitiveShape } from "../../plugin/src/sql/schema.js";
import type { ModelSql } from "./decision-input.js";

type Node = Record<string, unknown>;
function node(value: unknown): value is Node {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A path, function argument or ordinal can decide which data leaves the database.
// Only hide a comparison operand against a named column or a row bound. The
// model must judge the unbounded read even when the query carries a limit.
function mask(value: unknown, parameters: Map<number, Node>, replace = false): void {
  if (Array.isArray(value)) {
    for (const child of value) mask(child, parameters);
    return;
  }
  if (!node(value)) return;
  if (value.A_Star || value.ParamRef || value.BooleanTest) throw Error();
  if (node(value.A_Const)) {
    // A neutral column name may leave the literal as the only sign of identity.
    const text = value.A_Const.sval;
    if (node(text) && typeof text.sval === "string" && sensitiveShape(text.sval)) throw Error();
    const at = value.A_Const.location;
    if (!replace || typeof at !== "number" || parameters.has(at)) throw Error();
    parameters.set(at, value);
    return;
  }
  const comparison =
    value.kind === "AEXPR_OP" &&
    Array.isArray(value.name) &&
    value.name.length === 1 &&
    /^(=|<>|<|>|<=|>=)$/.test(value.name[0]?.String?.sval);
  for (const [key, child] of Object.entries(value)) {
    const operand = key === "lexpr" ? value.rexpr : key === "rexpr" ? value.lexpr : null;
    mask(
      child,
      parameters,
      key === "limitCount" ||
        key === "limitOffset" ||
        (comparison && node(operand) && node(operand.ColumnRef)),
    );
  }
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

export function postgresInput(sql: string): ModelSql | null {
  try {
    const verdict = classifyPg(sql);
    if (!verdict || verdict.blocked || verdict.class !== "read") return null;
    const parsed = readPg(sql);
    if (!parsed || parsed === "ambiguous" || ordinaryBackslash(parsed.tokens)) return null;
    const original = parsed.tree.stmts;
    if (!original?.[0].stmt || !("SelectStmt" in original[0].stmt)) return null;
    const parameters = new Map<number, Node>();
    mask(original, parameters);

    // scanPg checks full coverage using UTF-8 byte offsets, including gaps.
    const tokens = scanPg(sql);
    if (!tokens) return null;
    const words: string[] = [];
    let offset = 0;
    let number = 0;
    for (const { t, v } of tokens) {
      const parameter = parameters.get(offset);
      offset += Buffer.byteLength(v);
      if (t === "ws" || t === "comment") continue;
      if (parameter) {
        delete parameter.A_Const;
        parameter.ParamRef = { number: ++number };
        words.push(`$${number}`);
      } else if (
        t === "str" ||
        !/^(?:[a-z_][a-z_0-9$]{0,62}|"[a-z_][a-z_0-9$]{0,62}"|[(),.;:+*/<>=!%^-]+)$/i.test(v)
      )
        return null;
      else words.push(v);
    }
    if (number !== parameters.size) return null;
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
