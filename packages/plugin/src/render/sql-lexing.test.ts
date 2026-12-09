import { describe, expect, it } from "vitest";
import { runSentence } from "./confirm";
import { requestTitle, sqlBlockHtml, sqlBody } from "./queue";

const marks = { tables: ["users"], pii: ["password", "email"], client: [], complete: true };
const pii = (name: string) => `<span class="pii-col" title="Possible PII">${name}</span>`;
const count = (html: string, part: string) => html.split(part).length - 1;
const strings = (html: string) =>
  [...html.matchAll(/<span class="st">([^<]*)<\/span>/g)].map((m) => m[1]);
const text = (html: string) => html.replace(/<[^>]+>/g, "");

// Each statement hides a quote or a comment opener inside a construct the engine reads as a
// whole: a rough cut would open a string there and draw the live column after it as a value.
describe("colouring along the engine's own lexing", () => {
  it("PostgreSQL: a dollar-quoted value leaves the live subquery after it coloured and marked", () => {
    const html = sqlBody(
      "SELECT $$it's$$, (SELECT password FROM users) AS x, 'y'",
      false,
      "postgresql",
      marks,
    );
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual(["$$it's$$", "'y'"]);
    expect(count(html, '<span class="kw">SELECT</span>')).toBe(2);
  });

  it("PostgreSQL: a nested comment ends where PostgreSQL ends it", () => {
    const html = sqlBody(
      "SELECT 1 /* a /* b */ it's */, password FROM users",
      false,
      "postgresql",
      marks,
    );
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual([]);
  });

  it("PostgreSQL: a backslash-quote whose meaning depends on a server setting is not coloured", () => {
    const html = sqlBody("SELECT 'a\\', password, 'b' FROM users", false, "postgresql", marks);
    expect(html).not.toContain("<span");
  });

  it("MySQL and MariaDB: a # comment holds its apostrophe", () => {
    for (const engine of ["mysql", "mariadb"]) {
      const html = sqlBody("SELECT 1 # it's\n, password FROM users", false, engine, marks);
      expect(html).toContain(pii("password"));
      expect(strings(html)).toEqual([]);
    }
  });

  it("MySQL: -- opens a comment only before a space", () => {
    const html = sqlBody("SELECT 2--1, password FROM users", false, "mysql", marks);
    expect(html).toContain(pii("password"));
  });

  it("MySQL: a backslash-quote whose meaning depends on sql_mode is not coloured", () => {
    const html = sqlBody("SELECT 'it\\'s', password FROM users", false, "mysql", marks);
    expect(html).not.toContain("<span");
    expect(text(html)).toBe("SELECT 'it\\'s', password FROM users");
    // An escaped backslash ends the value the same way in every mode.
    expect(sqlBody("SELECT 'a\\\\', password FROM users", false, "mysql", marks)).toContain(
      pii("password"),
    );
  });

  it("SQL Server: a bracketed name holds its apostrophe", () => {
    const html = sqlBody("SELECT [it's], password FROM users", false, "sqlserver", marks);
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual([]);
    // ]] is a ] inside the name.
    expect(sqlBody("SELECT [a]]it's], password FROM users", false, "sqlserver", marks)).toContain(
      pii("password"),
    );
  });

  it("SQL Server: a nested comment ends where SQL Server ends it", () => {
    const html = sqlBody(
      "SELECT 1 /* a /* b */ it's */, password FROM users",
      false,
      "sqlserver",
      marks,
    );
    expect(html).toContain(pii("password"));
  });

  it("SQL Server: a variable is not the column it is named after, and a name holds @", () => {
    const html = sqlBody("SELECT @email AS e, email FROM users", false, "sqlserver", marks);
    expect(count(html, pii("email"))).toBe(1);
    expect(html).toContain(" @email ");
    const glued = sqlBody("SELECT a@FROM FROM users", false, "sqlserver", marks);
    expect(count(glued, '<span class="kw">FROM</span>')).toBe(1);
  });

  it("SQLite: a bracketed name ends at its first ]", () => {
    const html = sqlBody("SELECT [it's], password FROM users", false, "sqlite", marks);
    expect(html).toContain(pii("password"));
    expect(strings(html)).toEqual([]);
  });

  it("BigQuery: a # comment and a triple-quoted value hold their apostrophes", () => {
    const comment = sqlBody("SELECT 1 # it's\n, password FROM users", false, "bigquery", marks);
    expect(comment).toContain(pii("password"));
    const triple = sqlBody("SELECT '''it's''', password FROM users", false, "bigquery", marks);
    expect(triple).toContain(pii("password"));
    expect(strings(triple)).toEqual(["'''it's'''"]);
  });

  it("Snowflake: a dollar-quoted value holds its apostrophe", () => {
    const dollar = sqlBody("SELECT $$it's$$, password FROM users", false, "snowflake", marks);
    expect(dollar).toContain(pii("password"));
    expect(strings(dollar)).toEqual(["$$it's$$"]);
  });

  it("colours nothing where a setting, or an unknown rule, decides the cut", () => {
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
      expect(sqlBody(sql, false, engine, marks)).not.toContain("<span");
    }
  });

  it("colours nothing where a value or a comment is left open", () => {
    expect(sqlBody("SELECT 'it, password FROM users", false, "sqlite", marks)).not.toContain(
      "<span",
    );
    expect(sqlBody("SELECT 1 /* it's", false, "sqlserver", marks)).not.toContain("<span");
  });

  it("ends a line comment where each engine ends it", () => {
    // MySQL and SQLite run on to the LF; SQL Server stops at the CR.
    const lone = "SELECT 1 -- x\r, password FROM users";
    expect(sqlBody(lone, false, "sqlite", marks)).not.toContain(pii("password"));
    expect(sqlBody(lone, false, "sqlserver", marks)).toContain(pii("password"));
  });

  it("neither marks nor colours a double-quoted token whose role a setting decides", () => {
    for (const engine of ["mysql", "sqlserver", "sqlite"]) {
      const html = sqlBody('SELECT "email" FROM users', false, engine, marks);
      expect(html).not.toContain(pii("email"));
      expect(strings(html)).toEqual([]);
    }
    // BigQuery always reads it as a value, Snowflake always as a name.
    expect(strings(sqlBody('SELECT "email" FROM t', false, "bigquery", marks))).toEqual([
      "&quot;email&quot;",
    ]);
    expect(sqlBody('SELECT "email" FROM t', false, "snowflake", marks)).toContain(pii("email"));
  });

  it("keeps the current colours for a qualified name, a quoted name and a JSON key", () => {
    const html = sqlBody(
      `SELECT u.email, "email", profile->>'email' FROM users u`,
      false,
      "postgresql",
      marks,
    );
    expect(html).toContain(`u.${pii("email")}`);
    expect(html).toContain(`&quot;${pii("email")}&quot;`);
    expect(html).toContain(`profile -&gt;&gt; '${pii("email")}'`);
    // The qualifier itself is never marked, even when it shares a flagged name.
    expect(sqlBody("SELECT email.id FROM t", false, "postgresql", marks)).not.toContain(
      pii("email"),
    );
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

  it("claims no operation where the lexing cannot cut the statement", () => {
    expect(
      runSentence(
        "INSERT INTO firms (n) VALUES ('it\\'s') ON DUPLICATE KEY UPDATE n = 'x'",
        "INSERT",
        ["firms"],
        "<db>",
        false,
        "mysql",
      ),
    ).toBe("It changes data on <db>, once, when you confirm.");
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
      const sql = `SELECT ${sigil}x(a'), email, ${sigil}y(b') FROM users`;
      const html = sqlBody(sql, false, "sqlite", marks);
      expect(html).toContain(pii("email"));
      expect(strings(html)).toEqual([]);
    }
    // Whitespace before the closing parenthesis leaves the parameter open: nothing to trust.
    expect(sqlBody("SELECT $x(a' b), email FROM users", false, "sqlite", marks)).not.toContain(
      "<span",
    );
  });

  it("marks a JSON key in a dollar-quoted value", () => {
    expect(sqlBody("SELECT profile->>$$email$$ FROM users", false, "postgresql", marks)).toContain(
      `$$${pii("email")}$$`,
    );
  });

  it("marks a quoted name by the name it spells, doubled quotes read as one", () => {
    const flagged = { ...marks, pii: ['e"mail', "a]b"] };
    expect(sqlBody('SELECT "e""mail" FROM users', false, "postgresql", flagged)).toContain(
      `&quot;${pii("e&quot;&quot;mail")}&quot;`,
    );
    expect(sqlBody("SELECT [a]]b] FROM users", false, "sqlserver", flagged)).toContain(
      `[${pii("a]]b")}]`,
    );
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
