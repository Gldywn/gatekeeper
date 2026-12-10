import { describe, expect, it } from "vitest";
import { classifyQuery } from "../sql/classify";
import { engineFor } from "../sql/engine";
import { highlight } from "../sql/highlight";
import { runSentence } from "./confirm";
import { requestTitle, sqlBlockHtml, sqlBody } from "./queue";

const marks = { tables: ["users"], pii: ["password", "email"], client: [], complete: true };
const pii = (name: string) => `<span class="pii-col" title="Possible PII">${name}</span>`;
const count = (html: string, part: string) => html.split(part).length - 1;
const strings = (html: string) =>
  [...html.matchAll(/<span class="st">([^<]*)<\/span>/g)].map((m) => m[1]);
const text = (html: string) => html.replace(/<[^>]+>/g, "");
// What the app draws: uncoloured where no parser reads the statement, as the card decides.
const shown = (sql: string, engine: string, m = marks) => {
  expect(classifyQuery(sql, engine).class).not.toBe("unknown");
  return sqlBody(sql, false, engine, m);
};
// The cut alone, for a spelling no parser reads: the display isolates along it all the same.
const cut = (sql: string, engine: string) => engineFor(engine).lex(sql);
const live = (sql: string, engine: string, word = "password") =>
  cut(sql, engine)?.some((t) => t.t === "word" && t.v === word) ?? false;

// Each statement hides a quote or a comment opener inside a construct the engine reads as a
// whole: a rough cut would open a string there and draw the live column after it as a value.
describe("colouring along the engine's own lexing", () => {
  it("PostgreSQL: a dollar-quoted value leaves the live subquery after it coloured and marked", () => {
    const html = shown("SELECT $$it's$$, (SELECT password FROM users) AS x, 'y'", "postgresql");
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual(["$$it's$$", "'y'"]);
    expect(count(html, '<span class="kw">SELECT</span>')).toBe(2);
  });

  it("PostgreSQL: a nested comment ends where PostgreSQL ends it", () => {
    const html = shown("SELECT 1 /* a /* b */ it's */, password FROM users", "postgresql");
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual([]);
  });

  it("PostgreSQL: a backslash-quote whose meaning depends on a server setting has no cut", () => {
    const sql = "SELECT 'a\\', password, 'b' FROM users";
    expect(cut(sql, "postgresql")).toBeNull();
    expect(sqlBody(sql, true, "postgresql", marks)).toBe(sql);
  });

  it("MySQL and MariaDB: a # comment holds its apostrophe", () => {
    for (const engine of ["mysql", "mariadb"]) {
      const html = shown("SELECT 1 # it's\n, password FROM users", engine);
      expect(html).toContain(pii("password"));
      expect(strings(html)).toEqual([]);
    }
  });

  it("MySQL: -- opens a comment only before whitespace or a control character", () => {
    expect(live("SELECT 2--1, password FROM users", "mysql")).toBe(true);
    // DEL is a control character to MySQL: the line is a comment.
    expect(live("SELECT 1 --\x7f 'a\n, password FROM users", "mysql")).toBe(true);
    expect(live("SELECT 1 --\x7f password\n, 2 FROM users", "mysql")).toBe(false);
  });

  it("MySQL: a backslash-quote whose meaning depends on sql_mode is shown plain", () => {
    const sql = "SELECT 'it\\'s', password FROM users";
    expect(cut(sql, "mysql")).toBeNull();
    expect(shown(sql, "mysql")).toBe(sql);
    // An escaped backslash ends the value the same way in every mode.
    expect(shown("SELECT 'a\\\\', password FROM users", "mysql")).toContain(pii("password"));
  });

  it("SQL Server: a bracketed name holds its apostrophe", () => {
    const html = shown("SELECT [it's], password FROM users", "sqlserver");
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual([]);
    // ]] is a ] inside the name.
    expect(live("SELECT [a]]it's], password FROM users", "sqlserver")).toBe(true);
  });

  it("SQL Server: a nested comment ends where SQL Server ends it", () => {
    const html = shown("SELECT 1 /* a /* b */ it's */, password FROM users", "sqlserver");
    expect(html).toContain(pii("password"));
  });

  it("SQL Server: a variable is not the column it is named after, and a name holds @", () => {
    const html = shown("SELECT @email AS e, email FROM users", "sqlserver");
    expect(count(html, pii("email"))).toBe(1);
    expect(html).toContain(" @email ");
    const glued = shown("SELECT a@FROM FROM users", "sqlserver");
    expect(count(glued, '<span class="kw">FROM</span>')).toBe(1);
  });

  it("SQLite: a bracketed name ends at its first ]", () => {
    expect(live("SELECT [it's], password FROM users", "sqlite")).toBe(true);
    expect(live("SELECT [a]], password, [b] FROM users", "sqlite")).toBe(true);
  });

  it("BigQuery: a # comment and a triple-quoted value hold their apostrophes", () => {
    const comment = shown("SELECT 1 # it's\n, password FROM users", "bigquery");
    expect(comment).toContain(pii("password"));
    const triple = "SELECT '''it's''', password FROM users";
    expect(live(triple, "bigquery")).toBe(true);
    expect(cut(triple, "bigquery")?.find((t) => t.t === "str")?.v).toBe("'''it's'''");
  });

  it("Snowflake: a dollar-quoted value holds its apostrophe", () => {
    const dollar = shown("SELECT $$it's$$, password FROM users", "snowflake");
    expect(dollar).toContain(pii("password"));
    expect(strings(dollar)).toEqual(["$$it's$$"]);
  });

  it("has no cut where a setting, or an unknown rule, decides it", () => {
    for (const [engine, sql] of [
      // No server reference says where Snowflake reads // as a comment.
      ["snowflake", "SELECT 1 // it's\n, password FROM users"],
      // MariaDB reads [ as a quote under sql_mode=MSSQL.
      ["mariadb", "SELECT [a'], 'b', [c'] FROM users"],
      // MySQL runs the body of an executable comment.
      ["mysql", "SELECT 1 /*! , password */ FROM users"],
      // An engine read with the PostgreSQL grammar has no lexical facts here.
      ["oracle", "SELECT q'[it's]', password FROM users"],
      ["redshift", "SELECT password FROM users"],
    ]) {
      expect(cut(sql, engine)).toBeNull();
      expect(sqlBody(sql, false, engine, marks)).not.toContain("<span");
    }
  });

  it("has no cut where a value or a comment is left open", () => {
    expect(cut("SELECT 'it, password FROM users", "sqlite")).toBeNull();
    expect(cut("SELECT 1 /* it's", "sqlserver")).toBeNull();
  });

  it("ends a line comment where each engine ends it", () => {
    // SQLite runs on to the LF; SQL Server stops at the CR.
    const lone = "SELECT 1 -- x\r, password FROM users";
    expect(live(lone, "sqlite")).toBe(false);
    expect(live(lone, "sqlserver")).toBe(true);
  });

  // A break drawn inside a comment would show the text the engine still reads as a comment on a
  // line of its own, as if it ran (operator decision).
  it("draws a lone CR inside a comment as its marker, without a break", () => {
    const lone = "SELECT 1 -- x\r, password FROM users";
    for (const engine of ["sqlite", "mysql", "mariadb"]) {
      const html = sqlBody(lone, classifyQuery(lone, engine).class === "unknown", engine, marks);
      expect(html).toBe("SELECT 1 -- x[U+000D], password FROM users");
    }
    // Where the comment ends at the CR, the CR still breaks the line.
    expect(sqlBody(lone, true, "sqlserver")).toContain('-- x<span class="cr">&#13;</span>,');
    // In a block comment too, but a CRLF is a line end like any other.
    expect(sqlBody("SELECT 1 /* a\rb */", false, "postgresql")).toContain("/* a[U+000D]b */");
    expect(sqlBody("SELECT 1 -- x\r\n, 2", true, "mysql")).toBe("SELECT 1 -- x&#13;\n, 2");
  });

  // An agent can refuse the cut with one literal: where a lone CR never ends a comment, every one
  // shows as its marker there (operator decision).
  it("draws every lone CR as its marker where no cut holds, on engines that read on past it", () => {
    for (const [engine, sql] of [
      ["mysql", "SELECT 'it\\'s' -- x\r, password FROM users"],
      ["mariadb", "SELECT 'it\\'s' -- x\r, password FROM users"],
      ["sqlite", "SELECT 1 -- x\r, password FROM users\n/*"],
    ]) {
      expect(cut(sql, engine)).toBeNull();
      expect(sqlBody(sql, true, engine)).toBe(sql.replace("\r", "[U+000D]"));
    }
    // A CR ends a comment on PostgreSQL, and nothing is known of an engine without rules.
    for (const [engine, sql] of [
      ["postgresql", "SELECT 'a\\' -- x\rDROP TABLE t"],
      ["redshift", "SELECT 1 -- x\rDROP TABLE t"],
    ]) {
      expect(cut(sql, engine)).toBeNull();
      expect(sqlBody(sql, true, engine)).toContain('-- x<span class="cr">&#13;</span>DROP');
    }
  });

  it("neither marks nor colours a double-quoted token whose role a setting decides", () => {
    for (const engine of ["mysql", "sqlserver", "sqlite"]) {
      expect(cut('SELECT "email" FROM users', engine)?.[2].t).toBe("quoted");
      const html = shown('SELECT "email" FROM users', engine);
      expect(html).not.toContain(pii("email"));
      expect(strings(html)).toEqual([]);
    }
    // BigQuery always reads it as a value, Snowflake always as a name.
    expect(strings(shown('SELECT "email" FROM t', "bigquery"))).toEqual(["&quot;email&quot;"]);
    expect(shown('SELECT "email" FROM t', "snowflake")).toContain(pii("email"));
  });

  it("keeps the current colours for a qualified name, a quoted name and a JSON key", () => {
    const html = shown(`SELECT u.email, "email", profile->>'email' FROM users u`, "postgresql");
    expect(html).toContain(`u.${pii("email")}`);
    expect(html).toContain(`&quot;${pii("email")}&quot;`);
    expect(html).toContain(`profile -&gt;&gt; '${pii("email")}'`);
    // The qualifier itself is never marked, even when it shares a flagged name.
    expect(shown("SELECT email.id FROM t", "postgresql")).not.toContain(pii("email"));
  });
});

// Right-to-left letters reorder what sits next to them on screen unless each token holding one is
// drawn as its own left-to-right run.
describe("each token holding a letter beyond ASCII is its own bidi run", () => {
  const sql = "SELECT transfer('אב', 'גד', 100) AS \"שם\"";

  it("isolates every literal and quoted name, coloured or not, in a left-to-right block", () => {
    for (const verbatim of [false, true]) {
      const html = sqlBlockHtml(sql, verbatim, "postgresql");
      expect(html).toContain('<code class="sql-body" dir="ltr">');
      for (const token of ["'אב'", "'גד'", "&quot;שם&quot;"]) {
        expect(html).toMatch(new RegExp(`<bdi dir="ltr">(?:<span class="st">)?${token}`));
      }
      expect(text(html)).toContain("transfer('אב', 'גד', 100)");
      // Copy SQL carries the statement as sent: no direction mark added.
      expect(html).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    }
  });

  it("isolates the tokens of a request's one-line title", () => {
    const title = requestTitle({ sql }, "postgresql");
    expect(title).toContain(`<bdi dir="ltr">'אב'</bdi>`);
    expect(text(title).replace(/&quot;/g, '"')).toBe(sql);
  });

  // An agent can force the plain path with one literal: two values must not swap there either.
  it("isolates each run beyond ASCII where no cut holds", () => {
    for (const [engine, sql] of [
      ["mysql", "INSERT INTO pay (a, s, b, n) VALUES ('א', 1000, 900000, 'ב'), ('\\'', 0, 0, '')"],
      ["snowflake", "INSERT INTO pay (a, s, b, n) VALUES ('א', 1000, 900000, 'ב') // x"],
      ["redshift", "INSERT INTO pay (a, s, b, n) VALUES ('א', 1000, 900000, 'ב')"],
    ]) {
      for (const html of [sqlBody(sql, false, engine), requestTitle({ sql }, engine)]) {
        expect(html).toContain(`'<bdi dir="ltr">א</bdi>', 1000, 900000, '<bdi dir="ltr">ב</bdi>'`);
        expect(text(html)).toBe(sql);
      }
    }
  });
});

describe("the run confirm's upsert sentence reads the engine's own lexing", () => {
  it("finds the update a MySQL # comment no longer hides", () => {
    expect(
      runSentence(
        "INSERT INTO firms (id) VALUES (1) # it's\nON DUPLICATE KEY UPDATE id = 2",
        "INSERT",
        ["firms"],
        "<db>",
        false,
        "mysql",
      ),
    ).toContain("It adds or changes rows of");
  });

  it("never says an INSERT only adds rows where the lexing cannot cut the statement", () => {
    for (const [engine, sql] of [
      ["mysql", "INSERT INTO firms (n) VALUES ('it\\'s')"],
      ["redshift", "INSERT INTO firms (n) VALUES (1)"],
    ]) {
      expect(runSentence(sql, "INSERT", ["firms"], "<db>", false, engine)).toContain(
        "It adds or changes rows of",
      );
    }
  });

  it("reads an upsert clause only from consecutive words", () => {
    const say = (sql: string) => runSentence(sql, "INSERT", ["target"], "<db>", false);
    expect(say("INSERT INTO target SELECT x$on, conflict, x$do, update FROM source")).toContain(
      "It adds rows to",
    );
    expect(say("INSERT INTO target SELECT a FROM s ON CONFLICT (a) DO UPDATE SET a = 1")).toContain(
      "It adds or changes rows of",
    );
  });
});

// Found in the cross-read: each input reached a wrong cut, a lost mark or a cut marker.
describe("the cut holds on the engine's rarer spellings", () => {
  it("SQLite: a Tcl-style parameter holds its parenthesised suffix", () => {
    for (const sigil of ["$", "@", ":", "#"]) {
      expect(live(`SELECT ${sigil}x(a'), email, ${sigil}y(b') FROM users`, "sqlite", "email")).toBe(
        true,
      );
    }
    // Whitespace before the closing parenthesis leaves the parameter open: nothing to trust.
    expect(cut("SELECT $x(a' b), email FROM users", "sqlite")).toBeNull();
  });

  it("marks a JSON key in a dollar-quoted value", () => {
    expect(shown("SELECT profile->>$$email$$ FROM users", "postgresql")).toContain(
      `$$${pii("email")}$$`,
    );
  });

  it("marks a quoted name by the name it spells, doubled quotes read as one", () => {
    const flagged = { ...marks, pii: ['e"mail', "a]b"] };
    expect(shown('SELECT "e""mail" FROM users', "postgresql", flagged)).toContain(
      `&quot;${pii("e&quot;&quot;mail")}&quot;`,
    );
    // No parser reads ]] on SQL Server here: the renderer alone.
    const bracket = cut("SELECT [a]]b] FROM users", "sqlserver") ?? [];
    expect(highlight(bracket, flagged)).toContain(`[${pii("a]]b")}]`);
  });

  it("refuses a PostgreSQL cut before laying the statement out", () => {
    const sql = "SELECT 'a\\', email, 'b' FROM users";
    expect(sqlBody(sql, false, "postgresql", marks)).toBe(sql);
  });

  it("never cuts a hidden character's marker out of a title, with or without a cut", () => {
    for (const engine of ["postgresql", "redshift", undefined]) {
      const title = text(requestTitle({ sql: `SELECT '${"a".repeat(128)}\u202e'` }, engine));
      expect(title).not.toMatch(/\[U\+[0-9A-F]{0,3}\.\.\.$/);
      expect(title.endsWith("...")).toBe(true);
    }
  });

  it("folds only space, tab and line breaks in a title: other controls show as markers", () => {
    for (const engine of ["postgresql", "redshift"]) {
      expect(text(requestTitle({ sql: "SELECT 'a\fb',\v1" }, engine))).toBe(
        "SELECT 'a[U+000C]b',[U+000B]1",
      );
      expect(text(requestTitle({ sql: "DELETE FROM t x\u00a0WHERE\u00a0false\n" }, engine))).toBe(
        "DELETE FROM t x[U+00A0]WHERE[U+00A0]false",
      );
      expect(text(requestTitle({ sql: "SELECT *\n\tFROM  t" }, engine))).toBe("SELECT * FROM t");
    }
  });
});
