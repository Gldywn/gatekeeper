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
