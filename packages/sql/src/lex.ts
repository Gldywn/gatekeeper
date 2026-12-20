import type { Tok } from "./format";

// Facts of each grammar at the engine's default settings, from its vendor's lexical reference.
// Where a setting can move a boundary the cut is refused (null), and the SQL shows plain.

interface Quote {
  close: string;
  // A name, a value, or either one depending on a setting (shown as neither).
  role: "name" | "str" | "quoted";
  doubled: boolean;
  // A backslash escapes the next character always, or only in some setting of the session.
  backslash?: "always" | "setting";
}

interface Lexicon {
  // What may open a variable or a parameter (repeated: @@), then what a bare name may hold
  // besides ASCII letters, digits, `_` and anything beyond ASCII.
  sigils: string;
  name: string;
  // A variable may go on with Tcl's `::name` and end in a `(...)` suffix (SQLite).
  tcl?: boolean;
  // Line comments besides `--`, which end at LF only, or at CR as well.
  line: string[];
  lf?: boolean;
  // `--` opens a comment only before whitespace or a control character.
  dashSpace?: boolean;
  nest?: boolean;
  quotes: Record<string, Quote>;
  triple?: boolean;
  dollar?: boolean;
  // What a setting, or an executable comment, gives a meaning the cut cannot know.
  unsure?: RegExp;
}

const VALUE: Quote = { close: "'", role: "str", doubled: true };
// Double quotes name an object or quote a value, by ANSI_QUOTES, QUOTED_IDENTIFIER or SQLite's
// fallback for an unknown name.
const EITHER: Quote = { close: '"', role: "quoted", doubled: true };
const BACKTICK: Quote = { close: "`", role: "name", doubled: true };

const MYSQL: Lexicon = {
  sigils: "@",
  name: "$",
  line: ["#"],
  lf: true,
  dashSpace: true,
  quotes: {
    "'": { ...VALUE, backslash: "setting" },
    '"': { ...EITHER, backslash: "setting" },
    "`": BACKTICK,
  },
  unsure: /\/\*!/y,
};

const LEXICONS: Record<string, Lexicon> = {
  mysql: MYSQL,
  // Brackets quote a name under sql_mode=MSSQL; /*M! runs like /*!.
  mariadb: { ...MYSQL, unsure: /\[|\/\*M?!/y },
  transactsql: {
    sigils: "@#",
    name: "@#$",
    line: [],
    nest: true,
    quotes: { "'": VALUE, '"': EITHER, "[": { close: "]", role: "name", doubled: true } },
  },
  sqlite: {
    sigils: "@:$#",
    name: "$",
    tcl: true,
    line: [],
    lf: true,
    quotes: {
      "'": VALUE,
      '"': EITHER,
      "`": BACKTICK,
      "[": { close: "]", role: "name", doubled: false },
    },
  },
  bigquery: {
    sigils: "@",
    name: "",
    line: ["#"],
    triple: true,
    quotes: {
      "'": { close: "'", role: "str", doubled: false, backslash: "always" },
      '"': { close: '"', role: "str", doubled: false, backslash: "always" },
      "`": { close: "`", role: "name", doubled: false, backslash: "always" },
    },
  },
  snowflake: {
    sigils: "$@",
    name: "$",
    line: [],
    dollar: true,
    quotes: { "'": { ...VALUE, backslash: "always" }, '"': { ...EITHER, role: "name" } },
    // Its clients read // as a comment; no server reference says where.
    unsure: /\/\//y,
  },
};

// Longest first, so ">=" wins over ">" and "->>" over "->".
const MULTI_OPS = ["->>", "#>>", ">=", "<=", "<>", "!=", "||", "::", "->", "#>"];
const SPACE = /[ \t\n\r\f\v]/;
const LETTER = /[A-Za-z0-9_\u0080-\uffff]/;

// Whether a lone CR leaves the grammar's line comments running, so it never ends one.
export function crKeepsComments(grammar: string): boolean {
  return LEXICONS[grammar]?.lf === true;
}

// The statement cut by the facts of the grammar node-sql-parser reads it with, or null where the
// grammar has none here or the cut is not sound.
export function tokenize(sql: string, grammar?: string): Tok[] | null {
  const lx = grammar === undefined ? undefined : LEXICONS[grammar];
  if (!lx) return null;
  const toks: Tok[] = [];
  const n = sql.length;
  let i = 0;
  const push = (t: Tok["t"], j: number) => {
    toks.push({ t, v: sql.slice(i, j) });
    i = j;
  };
  while (i < n) {
    const c = sql[i];
    if (lx.unsure) {
      lx.unsure.lastIndex = i;
      if (lx.unsure.test(sql)) return null;
    }
    if (SPACE.test(c)) {
      let j = i + 1;
      while (j < n && SPACE.test(sql[j])) j++;
      push("ws", j);
      continue;
    }
    const next = sql.charCodeAt(i + 2);
    const dashes = sql.startsWith("--", i) && !(lx.dashSpace && next > 32 && next !== 127);
    if (dashes || lx.line.some((o) => sql.startsWith(o, i))) {
      let j = i + 1;
      while (j < n && sql[j] !== "\n" && (lx.lf || sql[j] !== "\r")) j++;
      push("comment", j);
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let depth = 0;
      let j = i;
      while (j < n) {
        if (sql.startsWith("/*", j) && (lx.nest || depth === 0)) {
          depth++;
          j += 2;
        } else if (sql.startsWith("*/", j)) {
          j += 2;
          if (--depth === 0) break;
        } else j++;
      }
      if (depth > 0) return null;
      push("comment", j);
      continue;
    }
    if (lx.dollar && sql.startsWith("$$", i)) {
      const end = sql.indexOf("$$", i + 2);
      if (end === -1) return null;
      push("str", end + 2);
      continue;
    }
    const quote = lx.quotes[c];
    if (quote) {
      const triple = lx.triple && sql.startsWith(c.repeat(3), i);
      const close = triple ? c.repeat(3) : quote.close;
      let j = i + close.length;
      for (;;) {
        if (j >= n) return null;
        if (quote.backslash && sql[j] === "\\") {
          // Whether this quote ends the value is the session's to say.
          if (quote.backslash === "setting" && sql.startsWith(close, j + 1)) return null;
          j += 2;
        } else if (sql.startsWith(close, j)) {
          j += close.length;
          if (triple || !quote.doubled || !sql.startsWith(close, j)) break;
          j += close.length;
        } else j++;
      }
      push(quote.role, j);
      continue;
    }
    let j = i;
    while (j < n && lx.sigils.includes(sql[j])) j++;
    const named = j;
    for (;;) {
      while (j < n && (LETTER.test(sql[j]) || lx.name.includes(sql[j]))) j++;
      if (!lx.tcl || named === i) break;
      if (sql.startsWith("::", j)) {
        j += 2;
        continue;
      }
      // Anything but whitespace up to the `)`, quotes included.
      if (sql[j] === "(" && j > named) {
        while (j < n && !SPACE.test(sql[j]) && sql[j] !== ")") j++;
        if (sql[j] !== ")") return null;
        j++;
      }
      break;
    }
    if (j > i) {
      push("word", j);
      continue;
    }
    const op = MULTI_OPS.find((o) => sql.startsWith(o, i));
    push(op ? "op" : "punct", i + (op?.length ?? 1));
  }
  return toks;
}
