import { describe, expect, it } from "vitest";
import { classifyQuery } from "../../../sql/src/classify";
import { engineFor } from "../../../sql/src/engine";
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

  it("has no cut where a value or a comment is left open", () => {
    for (const sql of [
      "SELECT 'open, password FROM users",
      "SELECT 1 /* open, password FROM users",
    ]) {
      expect(cut(sql, "postgresql"), sql).toBeNull();
    }
  });

  // A break drawn inside a comment would show the text the engine still reads as a comment on a
  // line of its own, as if it ran (operator decision).
  it("draws a lone CR inside a comment as its marker, without a break", () => {
    // PostgreSQL reads a block comment on past a lone CR.
    expect(sqlBody("SELECT 1 /* a\rb */", false, "postgresql")).toContain("/* a[U+000D]b */");
  });

  it("draws a lone CR as a break where no cut holds, as it ends a comment on PostgreSQL", () => {
    const sql = "SELECT 'a\\' -- x\rDROP TABLE t";
    expect(cut(sql, "postgresql")).toBeNull();
    expect(sqlBody(sql, true, "postgresql")).toContain('-- x<span class="cr">&#13;</span>DROP');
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
    const sql = "INSERT INTO pay (a, s, b, n) VALUES ('א', 1000, 900000, 'ב'), ('\\'', 0, 0, '')";
    expect(cut(sql, "postgresql")).toBeNull();
    for (const html of [sqlBody(sql, false, "postgresql"), requestTitle({ sql }, "postgresql")]) {
      expect(html).toContain(`'<bdi dir="ltr">א</bdi>', 1000, 900000, '<bdi dir="ltr">ב</bdi>'`);
      expect(text(html)).toBe(sql);
    }
  });
});

// Found in the cross-read: each input reached a wrong cut, a lost mark or a cut marker.
describe("the cut holds on the engine's rarer spellings", () => {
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
  });

  it("refuses a PostgreSQL cut before laying the statement out", () => {
    const sql = "SELECT 'a\\', email, 'b' FROM users";
    expect(sqlBody(sql, false, "postgresql", marks)).toBe(sql);
  });

  it("never cuts a hidden character's marker out of a title, with or without a cut", () => {
    for (const engine of ["postgresql", undefined]) {
      const title = text(requestTitle({ sql: `SELECT '${"a".repeat(128)}\u202e'` }, engine));
      expect(title).not.toMatch(/\[U\+[0-9A-F]{0,3}\.\.\.$/);
      expect(title.endsWith("...")).toBe(true);
    }
  });

  it("folds only space, tab and line breaks in a title: other controls show as markers", () => {
    for (const engine of ["postgresql"]) {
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
