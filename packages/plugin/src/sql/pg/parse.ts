import { loadModule, type ParseResult, parseSync, type ScanToken, scanSync } from "libpg-query";
import type { Tok } from "../format.js";

// PostgreSQL's grammar ships as WASM and compiles once, asynchronously; every parse after that
// is synchronous, so callers in rendering stay synchronous too. Until it loads, a parse throws.
// Given the bytes, every instance, reloads after a WASM exception included, is built from them.
export async function loadPgParser(wasm?: Uint8Array): Promise<boolean> {
  try {
    await loadModule(wasm ? { wasm } : undefined);
    return true;
  } catch {
    return false;
  }
}

// libpg_query's scanner token for a string constant: plain, E'', N'' (its quote part) or dollar.
const SCONST = 261;

export interface PgText {
  tree: ParseResult;
  tokens: ScanToken[];
}

// "ambiguous" when the text may not mean what the parser reads: C stops at a NUL, and with the
// server's standard_conforming_strings off (the parser assumes on) a backslash-quote moves
// statement ends. Null when PostgreSQL's grammar rejects the text.
export function readPg(sql: string): PgText | "ambiguous" | null {
  if (sql.includes("\0")) return "ambiguous";
  try {
    const tokens = scanSync(sql).tokens;
    if (tokens.some((t) => ordinaryString(t) && t.text.includes("\\'"))) return "ambiguous";
    return { tree: parseSync(sql), tokens };
  } catch {
    return null;
  }
}

// A string constant as written between its delimiters, escapes kept, so it still matches the
// query text; null when no string token starts at that byte offset.
export function writtenString(tokens: ScanToken[], location: number): string | null {
  const text = tokens.find((t) => t.start === location && t.tokenType === SCONST)?.text;
  if (text === undefined) return null;
  if (text.startsWith("$")) {
    // The tag is whatever the scanner accepted, non-ASCII letters included: take it as written.
    const tag = text.slice(0, text.indexOf("$", 1) + 1);
    return text.slice(tag.length, -tag.length);
  }
  return text.replace(/^[eE]/, "").slice(1, -1);
}

// An ordinary string holding a backslash: its value depends on the server's
// standard_conforming_strings, which the parser does not know.
export function ordinaryBackslash(tokens: ScanToken[]): boolean {
  return tokens.some((t) => ordinaryString(t) && t.text.includes("\\"));
}

function ordinaryString(token: ScanToken): boolean {
  return token.tokenType === SCONST && !/^[eE$]/.test(token.text);
}

// libpg_query's token kinds (its gram.h order) that the layout tells apart; a kind below 256 is
// that single character. A constant of either string family or bit string, an operator, a comment.
const STRINGS = new Set([SCONST, 262, 263, 264]);
const OPERATORS = new Set([265, 268, 269, 270, 271, 272, 273, 274]);
const COMMENTS = new Set([275, 276]);
// IDENT and UIDENT: a bare name, or one in double quotes.
const NAMES = new Set([258, 259]);
// PostgreSQL's own whitespace (`space` in its scan.l): a gap holding anything else is not one.
const SPACE = /^[ \t\n\r\f\v]*$/;

// The statement cut by PostgreSQL's own scanner, whitespace between tokens included; null when
// the scanner rejects it or its cut does not cover the text with tokens and whitespace alone.
export function scanPg(sql: string): Tok[] | null {
  let tokens: ScanToken[];
  try {
    tokens = scanSync(sql).tokens;
  } catch {
    return null;
  }
  // The scanner counts UTF-8 bytes, a string index counts UTF-16 units. A lone surrogate is
  // scanned as U+FFFD, three bytes, as counted here.
  const index: number[] = [];
  let byte = 0;
  for (let i = 0; i < sql.length; ) {
    index[byte] = i;
    const cp = sql.codePointAt(i) ?? 0;
    byte += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    i += cp < 0x10000 ? 1 : 2;
  }
  index[byte] = sql.length;
  const toks: Tok[] = [];
  let at = 0;
  const gap = (end: number): boolean => {
    const v = sql.slice(at, end);
    if (v) toks.push({ t: "ws", v });
    return SPACE.test(v);
  };
  for (const token of tokens) {
    const start = index[token.start];
    const end = index[token.end];
    if (start === undefined || end === undefined || start < at || !gap(start)) return null;
    const k = token.tokenType;
    const v = sql.slice(start, end);
    const t = COMMENTS.has(k)
      ? "comment"
      : STRINGS.has(k)
        ? "str"
        : OPERATORS.has(k)
          ? "op"
          : k < 256
            ? "punct"
            : NAMES.has(k) && /^(?:u&)?"/i.test(v)
              ? "name"
              : "word";
    toks.push({ t, v, k });
    at = end;
  }
  return gap(sql.length) ? toks : null;
}

// What the display colours and isolates by: the scanner's cut, refused where a backslash-quote
// makes it depend on standard_conforming_strings, as readPg refuses it.
export function lexPg(sql: string): Tok[] | null {
  const toks = scanPg(sql);
  return toks?.some((t) => t.k === SCONST && !/^[eE$]/.test(t.v) && t.v.includes("\\'"))
    ? null
    : toks;
}
