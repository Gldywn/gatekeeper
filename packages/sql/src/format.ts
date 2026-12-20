// Display-only SQL pretty printer. It reflows whitespace between the tokens of the engine's own
// scanner and nothing else: a value, a quoted name or a comment is one token, kept as written.
// Re-scanning the result backstops that, falling back to the statement as written on any drift.

// A quoted name, a value, or "quoted": either one, as a session setting decides.
type TokType = "str" | "name" | "quoted" | "word" | "op" | "punct" | "comment" | "ws";
export interface Tok {
  t: TokType;
  v: string;
  // The scanner's own kind for the token, where an engine's scanner cut it.
  k?: number;
}

// The engine's scanner: the statement cut into its tokens and the whitespace between them,
// or null where the engine has none or cannot cut the text.
export type Scan = (sql: string) => Tok[] | null;

// Drives only the space-before-"(" choice (a keyword wants a space, a function call
// does not); it never affects which tokens are emitted.
const KEYWORDS = new Set([
  "select",
  "distinct",
  "all",
  "from",
  "where",
  "group",
  "by",
  "order",
  "having",
  "limit",
  "offset",
  "join",
  "inner",
  "left",
  "right",
  "full",
  "outer",
  "cross",
  "on",
  "using",
  "union",
  "except",
  "intersect",
  "and",
  "or",
  "not",
  "in",
  "exists",
  "between",
  "like",
  "ilike",
  "is",
  "null",
  "as",
  "case",
  "when",
  "then",
  "else",
  "end",
  "asc",
  "desc",
  "over",
  "partition",
  "with",
  "values",
  "returning",
  "interval",
  "filter",
  "within",
]);

function nextSig(toks: Tok[], k: number): number {
  let j = k + 1;
  while (j < toks.length && toks[j].t === "ws") j++;
  return j;
}

function wordAt(toks: Tok[], k: number): string {
  return k < toks.length && toks[k].t === "word" ? toks[k].v.toLowerCase() : "";
}

// A clause keyword (possibly multi-word) starting at word index i; returns the last
// token index it spans, or -1 when i does not begin a clause.
function clauseEnd(toks: Tok[], i: number): number {
  const w = toks[i].v.toLowerCase();
  const j = nextSig(toks, i);
  const w2 = wordAt(toks, j);
  const k = nextSig(toks, j);
  const w3 = wordAt(toks, k);
  if ((w === "group" || w === "order") && w2 === "by") return j;
  if (w === "union" && w2 === "all") return j;
  if (w === "left" || w === "right" || w === "full") {
    if (w2 === "outer" && w3 === "join") return k;
    if (w2 === "join") return j;
  }
  if ((w === "inner" || w === "cross") && w2 === "join") return j;
  if (
    [
      "from",
      "where",
      "having",
      "limit",
      "offset",
      "join",
      "union",
      "except",
      "intersect",
      "returning",
    ].includes(w)
  ) {
    return i;
  }
  return -1;
}

function reflow(toks: Tok[]): string {
  const lines: string[] = [];
  let cur = "";
  let depth = 0;
  let selectList = false;
  let prevVal = "";
  let prevType: TokType | "" = "";

  // A line ends on a token, never on padding: trimming it would cut a comment's own spaces.
  const flush = () => {
    if (cur.trim().length) lines.push(cur);
    cur = "";
  };
  const newLine = (indent: string) => {
    flush();
    cur = indent;
  };
  const atLineStart = () => cur.length === 0 || /^\s+$/.test(cur);
  const spaceBefore = (v: string): boolean => {
    if (atLineStart()) return false;
    if (v === "," || v === ")" || v === ";" || v === "::" || v === ".") return false;
    if (prevVal === "(" || prevVal === "::" || prevVal === ".") return false;
    if (v === "(") return prevType === "word" && KEYWORDS.has(prevVal.toLowerCase());
    return true;
  };
  const append = (tk: Tok) => {
    cur += (spaceBefore(tk.v) ? " " : "") + tk.v;
    prevVal = tk.v;
    prevType = tk.t;
  };

  // A WHERE, HAVING or join condition puts each top-level AND / OR on its own line, except the
  // AND of a BETWEEN and any inside a CASE, which belong to one expression.
  let conditions = false;
  let between = false;
  let caseDepth = 0;

  let i = 0;
  while (i < toks.length) {
    const tk = toks[i];
    if (tk.t === "ws") {
      i++;
      continue;
    }
    if (depth === 0 && tk.t === "word") {
      const lw = tk.v.toLowerCase();
      const end = clauseEnd(toks, i);
      if (end >= 0) {
        newLine("");
        for (let k = i; k <= end; k++) if (toks[k].t !== "ws") append(toks[k]);
        selectList = false;
        conditions = ["where", "having", "join"].includes(toks[end].v.toLowerCase());
        between = false;
        i = end + 1;
        continue;
      }
      if (lw === "case") caseDepth++;
      if (lw === "end" && caseDepth) caseDepth--;
      if (lw === "between" && !caseDepth) between = true;
      if ((lw === "and" || lw === "or") && conditions && !caseDepth) {
        if (lw === "and" && between) {
          between = false;
        } else {
          newLine("  ");
          append(tk);
          i++;
          continue;
        }
      }
      // SET lists its assignments one per line, as SELECT lists its columns.
      if (lw === "set") {
        newLine("");
        append(tk);
        selectList = true;
        conditions = false;
        newLine("  ");
        i++;
        continue;
      }
      if (lw === "select") {
        newLine("");
        append(tk);
        let adv = i + 1;
        const j = nextSig(toks, i);
        const w2 = wordAt(toks, j);
        if (w2 === "distinct" || w2 === "all") {
          append(toks[j]);
          adv = j + 1;
        }
        selectList = true;
        newLine("  ");
        i = adv;
        continue;
      }
      if (lw === "with") {
        newLine("");
        append(tk);
        i++;
        continue;
      }
    }
    if (depth === 0 && selectList && tk.t === "punct" && tk.v === ",") {
      append(tk);
      newLine("  ");
      i++;
      continue;
    }
    if (tk.t === "punct" && tk.v === "(") depth++;
    if (tk.t === "punct" && tk.v === ")") depth = Math.max(0, depth - 1);
    append(tk);
    i++;
  }
  flush();
  return lines.join("\n");
}

// The layout of a statement the scanner cut, as the scanner's own tokens, or null where it would
// not scan back to the same tokens, kind and text alike.
export function layout(toks: Tok[], scan: Scan): Tok[] | null {
  try {
    const out = reflow(toks);
    const again = scan(out);
    return out && again && sameTokens(toks, again) ? again : null;
  } catch {
    return null;
  }
}

// The statement laid out for reading, or null to show it as written: the engine has no scanner,
// or the layout would not scan back to the same tokens.
export function formatSql(sql: string, scan: Scan): string | null {
  try {
    const toks = scan(sql);
    return (
      (toks &&
        layout(toks, scan)
          ?.map((t) => t.v)
          .join("")) ??
      null
    );
  } catch {
    return null;
  }
}

// A token with no kind proves nothing: N'x' and N 'x' cut into the same texts.
function sameTokens(a: Tok[], b: Tok[]): boolean {
  const x = a.filter((t) => t.t !== "ws");
  const y = b.filter((t) => t.t !== "ws");
  return (
    x.length === y.length &&
    x.every((t, i) => t.k !== undefined && t.k === y[i].k && t.v === y[i].v)
  );
}
