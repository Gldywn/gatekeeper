import { describe, expect, it } from "vitest";
import { formatSql } from "./format";
import { scanPg } from "./pg/parse";

const fmt = (sql: string) => formatSql(sql, scanPg);

describe("formatSql", () => {
  it("puts each SELECT column on its own line and each clause on its own line", () => {
    const out = fmt(
      "SELECT id, email, created_at FROM users WHERE id = 5 ORDER BY created_at DESC LIMIT 10",
    );
    expect(out).toBe(
      [
        "SELECT",
        "  id,",
        "  email,",
        "  created_at",
        "FROM users",
        "WHERE id = 5",
        "ORDER BY created_at DESC",
        "LIMIT 10",
      ].join("\n"),
    );
  });

  it("keeps a function call tight and breaks the join onto its own line", () => {
    const out = fmt(
      "select u.id, count(o.id) as n from users u join orders o on o.user_id = u.id group by u.id",
    );
    expect(out).toBe(
      [
        "select",
        "  u.id,",
        "  count(o.id) as n",
        "from users u",
        "join orders o on o.user_id = u.id",
        "group by u.id",
      ].join("\n"),
    );
  });

  it("leaves a subquery inline rather than exploding it", () => {
    const out = fmt(
      "SELECT id FROM users WHERE id IN (SELECT user_id FROM orders WHERE total > 100)",
    );
    expect(out).toBe(
      [
        "SELECT",
        "  id",
        "FROM users",
        "WHERE id IN (SELECT user_id FROM orders WHERE total > 100)",
      ].join("\n"),
    );
  });

  it("never splits inside a string literal, even on a comma", () => {
    const out = fmt("SELECT name FROM t WHERE label = 'hello world, foo'");
    expect(out).toBe(["SELECT", "  name", "FROM t", "WHERE label = 'hello world, foo'"].join("\n"));
    expect(out).toContain("'hello world, foo'");
  });

  it("keeps a JSON accessor operator in one piece", () => {
    expect(fmt("SELECT profile->>'email' FROM crm.people")).toBe(
      ["SELECT", "  profile ->> 'email'", "FROM crm.people"].join("\n"),
    );
    expect(fmt("SELECT profile#>>'{contact,email}' FROM crm.people")).toBe(
      ["SELECT", "  profile #>> '{contact,email}'", "FROM crm.people"].join("\n"),
    );
  });

  it("lists SET assignments and WHERE conditions one per line, RETURNING on its own", () => {
    const out = fmt(
      "UPDATE invoices AS i SET status = 'void', voided_at = now() WHERE i.id = 'x' AND i.amount_eur = 120 OR i.copies > 1 RETURNING i.id, i.status",
    );
    expect(out).toBe(
      [
        "UPDATE invoices AS i",
        "SET",
        "  status = 'void',",
        "  voided_at = now()",
        "WHERE i.id = 'x'",
        "  AND i.amount_eur = 120",
        "  OR i.copies > 1",
        "RETURNING i.id, i.status",
      ].join("\n"),
    );
  });

  it("keeps the AND of a BETWEEN, any inside a CASE, and those of a subquery on their line", () => {
    expect(fmt("SELECT id FROM t WHERE a BETWEEN 1 AND 5 AND b = 2")).toBe(
      ["SELECT", "  id", "FROM t", "WHERE a BETWEEN 1 AND 5", "  AND b = 2"].join("\n"),
    );
    expect(fmt("SELECT id FROM t WHERE CASE WHEN a = 1 AND b = 2 THEN true END AND c = 3")).toBe(
      [
        "SELECT",
        "  id",
        "FROM t",
        "WHERE CASE WHEN a = 1 AND b = 2 THEN true END",
        "  AND c = 3",
      ].join("\n"),
    );
    expect(
      fmt("SELECT id FROM t WHERE NOT EXISTS (SELECT 1 FROM u WHERE u.a = 1 AND u.b = 2)"),
    ).toContain("WHERE NOT EXISTS (SELECT 1 FROM u WHERE u.a = 1 AND u.b = 2)");
    // A BETWEEN inside a CASE must not swallow the next top-level AND.
    expect(
      fmt("SELECT id FROM t WHERE CASE WHEN a BETWEEN 1 AND 5 THEN 1 END = 1 AND b = 2"),
    ).toContain("END = 1\n  AND b = 2");
  });

  it("is idempotent", () => {
    for (const sql of [
      "SELECT a, b FROM t WHERE a = 1",
      "select 1",
      "SELECT * FROM x LEFT OUTER JOIN y ON y.id = x.id",
      "SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)",
      "UPDATE t SET a = 1, b = 2 WHERE x = 1 AND y BETWEEN 1 AND 2 RETURNING id",
    ]) {
      const once = fmt(sql) ?? "";
      expect(fmt(once)).toBe(once);
    }
  });

  it("preserves every token (whitespace-insensitive) so meaning cannot change", () => {
    const strip = (s: string | null) => s?.replace(/\s+/g, "");
    for (const sql of [
      "SELECT a,b,c FROM t",
      "SELECT count(*) AS n FROM users u JOIN orders o ON o.uid=u.id",
      "SELECT id FROM a UNION ALL SELECT id FROM b",
      "SELECT id FROM t WHERE x>=1 AND y<>2",
    ]) {
      // These queries hold no spaces inside their string tokens, so raw whitespace
      // stripping is a fair token-equality proxy.
      expect(strip(fmt(sql))).toBe(strip(sql));
    }
  });

  it("keeps a token that spans bytes beyond ASCII whole, wherever it sits", () => {
    expect(fmt("SELECT 'é😀  x' AS a, \"ü  b\" FROM t WHERE c = 'ß'")).toBe(
      ["SELECT", "  'é😀  x' AS a,", '  "ü  b"', "FROM t", "WHERE c = 'ß'"].join("\n"),
    );
  });

  it("lays a dollar-quoted value out whole, tagged or not", () => {
    expect(fmt("SELECT $$a,\n  b$$ AS note, $t$x   y$t$ AS tag FROM n")).toBe(
      ["SELECT", "  $$a,\n  b$$ AS note,", "  $t$x   y$t$ AS tag", "FROM n"].join("\n"),
    );
  });

  // Each is a layout the reflow would produce that does not scan back to the same tokens.
  it("shows the statement as written when the layout would change a token", () => {
    // A space after N makes it a name: the texts match, the kinds do not.
    expect(fmt("SELECT N'x' AS n")).toBeNull();
    // What follows a line comment on its line would join the comment.
    expect(fmt("SELECT a -- c\n, b FROM t")).toBeNull();
    expect(fmt("SELECT 1 -- trailing  ")).toBe("SELECT\n  1 -- trailing  ");
  });

  it("lays nothing out without a scanner, or for text the scanner rejects", () => {
    expect(formatSql("SELECT a, b FROM t", () => null)).toBeNull();
    // A scanner that gives no kinds cannot prove the layout either.
    const kindless = (s: string) => scanPg(s)?.map(({ k: _k, ...t }) => t) ?? null;
    expect(formatSql("SELECT a, b FROM t", kindless)).toBeNull();
    expect(fmt("SELECT 'unterminated")).toBeNull();
    expect(fmt("")).toBeNull();
    expect(() => fmt("!!! not a query")).not.toThrow();
  });
});
