import { describe, expect, it } from "vitest";
import { highlight as render } from "./highlight";
import { tokenize } from "./lex";
import { lexPg } from "./pg/parse";

// The renderer over PostgreSQL's own cut, or another grammar's where named.
const highlight = (sql: string, pii?: string[], client?: string[], grammar?: string) =>
  render((grammar ? tokenize(sql, grammar) : lexPg(sql)) ?? [], { pii, client });

describe("highlight (pinned output for the Phase 2 rewrite)", () => {
  it("wraps SQL keywords in kw", () => {
    expect(highlight("SELECT id FROM users")).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> users',
    );
  });

  it("wraps aggregate/function names in fn", () => {
    expect(highlight("SELECT count(id) FROM users")).toBe(
      '<span class="kw">SELECT</span> <span class="fn">count</span>(id) <span class="kw">FROM</span> users',
    );
  });

  it("wraps string literals in st", () => {
    expect(highlight("SELECT id FROM users WHERE name = 'bob'")).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> users <span class="kw">WHERE</span> name = <span class="st">\'bob\'</span>',
    );
  });

  it("marks a pii column as pii-col", () => {
    expect(highlight("SELECT email FROM users", ["email"])).toBe(
      '<span class="kw">SELECT</span> <span class="pii-col" title="Possible PII">email</span> <span class="kw">FROM</span> users',
    );
  });

  it("marks a client column as client-col", () => {
    expect(highlight("SELECT company_name FROM accounts", undefined, ["company_name"])).toBe(
      '<span class="kw">SELECT</span> <span class="client-col" title="Client data">company_name</span> <span class="kw">FROM</span> accounts',
    );
  });

  it("never marks a value: the agent wrote it, so it already knows it", () => {
    expect(highlight("SELECT id FROM users WHERE token = 'secret'")).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> users <span class="kw">WHERE</span> token = <span class="st">\'secret\'</span>',
    );
  });

  it("leaves an E-string's prefix outside its literal", () => {
    expect(
      highlight("SELECT id FROM firms WHERE company_name = E'ACME'", undefined, ["company_name"]),
    ).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> firms <span class="kw">WHERE</span> <span class="client-col" title="Client data">company_name</span> = E<span class="st">\'ACME\'</span>',
    );
  });

  it("colours a dollar-quoted value as one value, as the scanner cuts it", () => {
    expect(
      highlight("SELECT id FROM firms WHERE company_name = $$ACME$$", undefined, ["company_name"]),
    ).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> firms <span class="kw">WHERE</span> <span class="client-col" title="Client data">company_name</span> = <span class="st">$$ACME$$</span>',
    );
  });

  it("marks a client column that is table-qualified", () => {
    expect(highlight("SELECT u.company_name FROM users u", undefined, ["company_name"])).toBe(
      '<span class="kw">SELECT</span> u.<span class="client-col" title="Client data">company_name</span> <span class="kw">FROM</span> users u',
    );
  });

  it("marks a pii column that is table-qualified", () => {
    expect(highlight("SELECT u.email FROM users u", ["email"])).toBe(
      '<span class="kw">SELECT</span> u.<span class="pii-col" title="Possible PII">email</span> <span class="kw">FROM</span> users u',
    );
  });

  it("composes the pii and client passes without corrupting a literal", () => {
    expect(
      highlight(
        "SELECT email, company_name FROM users WHERE plan = 'enterprise'",
        ["email"],
        ["company_name"],
      ),
    ).toBe(
      '<span class="kw">SELECT</span> <span class="pii-col" title="Possible PII">email</span>, <span class="client-col" title="Client data">company_name</span> <span class="kw">FROM</span> users <span class="kw">WHERE</span> plan = <span class="st">\'enterprise\'</span>',
    );
  });

  it("keeps a backtick-quoted pii identifier flagged (MySQL)", () => {
    expect(highlight("SELECT `email` FROM users", ["email"], [], "mysql")).toBe(
      '<span class="kw">SELECT</span> `<span class="pii-col" title="Possible PII">email</span>` <span class="kw">FROM</span> users',
    );
  });

  it("keeps a double-quoted client identifier flagged (ANSI/Postgres)", () => {
    expect(highlight('SELECT "company_name" FROM accounts', undefined, ["company_name"])).toBe(
      '<span class="kw">SELECT</span> &quot;<span class="client-col" title="Client data">company_name</span>&quot; <span class="kw">FROM</span> accounts',
    );
  });

  it("marks the key of a JSON accessor as the column it exposes", () => {
    expect(highlight("SELECT profile->>'email' FROM crm.people", ["email"])).toBe(
      '<span class="kw">SELECT</span> profile-&gt;&gt;\'<span class="pii-col" title="Possible PII">email</span>\' <span class="kw">FROM</span> crm.people',
    );
  });

  it("tints only the flagged segment of a JSON path", () => {
    expect(highlight("SELECT profile ->> '$.contact.email' FROM people", ["email"])).toBe(
      '<span class="kw">SELECT</span> profile -&gt;&gt; \'$.contact.<span class="pii-col" title="Possible PII">email</span>\' <span class="kw">FROM</span> people',
    );
    expect(
      highlight("SELECT profile#>>'{contact,company_name}' FROM crm.people", undefined, [
        "company_name",
      ]),
    ).toBe(
      '<span class="kw">SELECT</span> profile#&gt;&gt;\'{contact,<span class="client-col" title="Client data">company_name</span>}\' <span class="kw">FROM</span> crm.people',
    );
  });

  it("tints every flagged segment of a JSON path", () => {
    expect(
      highlight("SELECT profile#>>'{company,email}' FROM crm.people", ["email"], ["company"]),
    ).toBe(
      '<span class="kw">SELECT</span> profile#&gt;&gt;\'{<span class="client-col" title="Client data">company</span>,<span class="pii-col" title="Possible PII">email</span>}\' <span class="kw">FROM</span> crm.people',
    );
  });

  it("marks an awkward key in place, and never rewrites one it cannot find verbatim", () => {
    // The body must stay the statement as written. These keys classify only once the
    // heuristics strip their punctuation, and the annotation carries them as parsed.
    expect(highlight("SELECT profile->>'e\"mail\"' FROM t", ['e"mail"'])).toBe(
      '<span class="kw">SELECT</span> profile-&gt;&gt;\'<span class="pii-col" title="Possible PII">e&quot;mail&quot;</span>\' <span class="kw">FROM</span> t',
    );
    expect(highlight("SELECT profile->>'$.em$ail' FROM t", ["em$ail"])).toBe(
      '<span class="kw">SELECT</span> profile-&gt;&gt;\'$.<span class="pii-col" title="Possible PII">em$ail</span>\' <span class="kw">FROM</span> t',
    );
    // And a name that does not occur in the operand leaves the token alone.
    expect(highlight("SELECT profile->>'e\"mail\"' FROM t", ["email"])).toBe(
      '<span class="kw">SELECT</span> profile-&gt;&gt;<span class="st">\'e&quot;mail&quot;\'</span> <span class="kw">FROM</span> t',
    );
  });

  it("keeps a plain literal a value even when its text matches a flagged column", () => {
    expect(highlight("SELECT id FROM t WHERE note = 'email'", ["email"])).toBe(
      '<span class="kw">SELECT</span> id <span class="kw">FROM</span> t <span class="kw">WHERE</span> note = <span class="st">\'email\'</span>',
    );
  });

  it("leaves a quoted non-sensitive identifier untinted", () => {
    expect(highlight('SELECT "status" FROM t', ["email"], ["company_name"])).toBe(
      '<span class="kw">SELECT</span> &quot;status&quot; <span class="kw">FROM</span> t',
    );
  });
});

// PostgreSQL, MySQL and SQLite read every character beyond ASCII as part of a name: the colouring
// must not find a keyword inside one, nor miss a sensitive column whose name holds one.
describe("highlight on names beyond ASCII", () => {
  it("never colours a keyword inside a name", () => {
    const out = highlight("SELECT ssn FROM users u·WHERE·false");
    expect(out).not.toContain('<span class="kw">WHERE</span>');
    expect(out).toContain(` <bdi dir="ltr">u·WHERE·false</bdi>`);
  });

  it("marks a sensitive name as one word", () => {
    expect(highlight("SELECT courriel_étudiant FROM t", ["courriel_étudiant"])).toContain(
      '<span class="pii-col" title="Possible PII">courriel_étudiant</span>',
    );
  });
});
