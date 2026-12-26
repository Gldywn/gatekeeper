import { escapeSql } from "../../ui/src/html";
import type { Tok } from "./format";
import { JSON_OPERATORS, jsonKeyNames } from "./schema";

// Case-sensitive by design: the previous regex pass matched only the uppercase
// spellings, so INTERVAL etc. read as keywords only when written that way.
const KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "LIMIT",
  "AS",
  "AND",
  "OR",
  "JOIN",
  "ON",
  "INTERVAL",
  "DELETE",
  "UPDATE",
  "INSERT",
  "WITH",
]);
const FUNCTIONS = new Set(["count", "sum", "now", "avg", "max", "min"]);

// A marked token names its category on hover, matching the legend above the SQL; a plain
// string literal ("st") gets no label.
const MARK_TITLES: Record<string, string> = {
  "pii-col": "Possible personal data",
  "client-col": "Possible company data",
};
function markTitle(cls: string): string {
  return Object.hasOwn(MARK_TITLES, cls) ? ` title="${MARK_TITLES[cls]}"` : "";
}

// A key read through a JSON accessor is quoted like a value but names a column, so every
// flagged segment of the path is tinted like an identifier, in place. A segment the raw
// operand does not hold verbatim is left alone: the body must stay the query as written.
function jsonKeySpan(
  inner: string,
  piiSet: ReadonlySet<string>,
  clientSet: ReadonlySet<string>,
): string | null {
  let out = "";
  let cursor = 0;
  for (const seg of jsonKeyNames(inner)) {
    const key = seg.toLowerCase();
    const cls = piiSet.has(key) ? "pii-col" : clientSet.has(key) ? "client-col" : "";
    const at = cls ? inner.indexOf(seg, cursor) : -1;
    if (at === -1) {
      continue;
    }
    out += `${escapeSql(inner.slice(cursor, at))}<span class="${cls}"${markTitle(cls)}>${escapeSql(seg)}</span>`;
    cursor = at + seg.length;
  }
  return cursor === 0 ? null : out + escapeSql(inner.slice(cursor));
}

// The nearest token before or after i, past whitespace and comments.
function significant(toks: Tok[], i: number, step: 1 | -1): Tok | undefined {
  let j = i + step;
  while (toks[j]?.t === "ws" || toks[j]?.t === "comment") j += step;
  return toks[j];
}

// A name a dot follows qualifies the next one: only the last segment is classified, as before.
function marked(
  name: string,
  toks: Tok[],
  i: number,
  piiSet: ReadonlySet<string>,
  clientSet: ReadonlySet<string>,
): string {
  if (significant(toks, i, 1)?.v === ".") return "";
  const key = name.toLowerCase();
  return piiSet.has(key) ? "pii-col" : clientSet.has(key) ? "client-col" : "";
}

function markSpan(cls: string, text: string): string {
  return `<span class="${cls}"${markTitle(cls)}>${escapeSql(text)}</span>`;
}

// A quoted name or value: its opening delimiter (prefix included), what it holds, its closing one.
function delimit(v: string): [string, string, string] {
  const open = /^(?:\$[^$]*\$|[A-Za-z&]*['"`[])/.exec(v)?.[0] ?? "";
  const quote = open.startsWith("$") ? open : open.slice(-1);
  const close = quote === "[" ? "]" : quote;
  return [open, v.slice(open.length, v.length - close.length), close];
}

function coloured(
  toks: Tok[],
  i: number,
  piiSet: ReadonlySet<string>,
  clientSet: ReadonlySet<string>,
): string {
  const tk = toks[i];
  if (tk.t === "word") {
    if (KEYWORDS.has(tk.v)) return `<span class="kw">${tk.v}</span>`;
    if (FUNCTIONS.has(tk.v)) return `<span class="fn">${tk.v}</span>`;
    const cls = marked(tk.v, toks, i, piiSet, clientSet);
    return cls ? markSpan(cls, tk.v) : escapeSql(tk.v);
  }
  // A quoted name keeps its flag: quoting it does not make it a value. It is looked up by the
  // name it spells, a doubled closing quote read as one, and shown as written.
  if (tk.t === "name") {
    const [open, inner, close] = delimit(tk.v);
    const cls = marked(inner.split(close + close).join(close), toks, i, piiSet, clientSet);
    return cls ? `${escapeSql(open)}${markSpan(cls, inner)}${escapeSql(close)}` : escapeSql(tk.v);
  }
  // A value is never marked: the agent wrote it, so it already knows it. A key read through a
  // JSON accessor is the exception: it names a column.
  if (tk.t === "str") {
    const [open, inner, close] = delimit(tk.v);
    const prev = significant(toks, i, -1);
    if (prev?.t === "op" && JSON_OPERATORS.has(prev.v)) {
      const keys = jsonKeySpan(inner, piiSet, clientSet);
      if (keys !== null) return `${escapeSql(open)}${keys}${escapeSql(close)}`;
    }
    const prefix = /^[A-Za-z&]*/.exec(tk.v)?.[0] ?? "";
    return `${escapeSql(prefix)}<span class="st">${escapeSql(tk.v.slice(prefix.length))}</span>`;
  }
  return escapeSql(tk.v);
}

// Every strong right-to-left letter and every Arabic digit lies beyond ASCII. Drawn as its own
// left-to-right run, a token holding one cannot pull the tokens around it into reverse order.
const BEYOND_ASCII = /[^\0-\x7f]/;

// Without a cut, each run of characters beyond ASCII is the run: nothing moves across an ASCII
// character, though a value of several right-to-left words then reads word by word. Escaping
// writes ASCII only, so this runs on the escaped text.
export function isolateRuns(html: string): string {
  return html.replace(/[^\0-\x7f]+/g, (run) => `<bdi dir="ltr">${run}</bdi>`);
}

// The SQL block's HTML from the engine's own cut, so colour, marks and bidi runs follow the
// tokens the engine reads. Uncoloured, it keeps the runs: a statement no parser read, or one
// holding a hidden character.
export function highlight(
  toks: Tok[],
  marks?: { pii?: readonly string[]; client?: readonly string[] } | null,
  colour = true,
): string {
  const piiSet = new Set((marks?.pii ?? []).map((c) => c.toLowerCase()));
  const clientSet = new Set((marks?.client ?? []).map((c) => c.toLowerCase()));
  let out = "";
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    // "GROUP BY"/"ORDER BY" were matched as one keyword phrase (single space).
    if (
      colour &&
      (tk.v === "GROUP" || tk.v === "ORDER") &&
      tk.t === "word" &&
      toks[i + 1]?.v === " " &&
      toks[i + 2]?.t === "word" &&
      toks[i + 2].v === "BY"
    ) {
      out += `<span class="kw">${tk.v} BY</span>`;
      i += 2;
      continue;
    }
    const html = colour ? coloured(toks, i, piiSet, clientSet) : escapeSql(tk.v);
    out += BEYOND_ASCII.test(tk.v) ? `<bdi dir="ltr">${html}</bdi>` : html;
  }
  return out;
}
