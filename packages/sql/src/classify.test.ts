import { describe, expect, it } from "vitest";
import { classifyQuery, rank } from "./classify";

const pg = "postgresql";

describe("classifyQuery", () => {
  it("classifies plain reads", () => {
    for (const sql of [
      "SELECT 1",
      "select id, name from users where id = 1",
      "WITH t AS (SELECT 1 AS n) SELECT * FROM t",
    ]) {
      const v = classifyQuery(sql, pg);
      expect(v.class, sql).toBe("read");
      expect(v.blocked, sql).toBe(false);
    }
  });

  it("classifies plain writes", () => {
    expect(classifyQuery("INSERT INTO users (id) VALUES (1)", pg).class).toBe("write");
    expect(classifyQuery("UPDATE users SET name = 'x' WHERE id = 1", pg).class).toBe("write");
  });

  it("classifies destructive statements", () => {
    for (const sql of [
      "DELETE FROM users",
      "DROP TABLE users",
      "TRUNCATE users",
      "ALTER TABLE users ADD COLUMN x int",
      "CREATE TABLE t (id int)",
      "GRANT SELECT ON users TO bob",
    ]) {
      expect(classifyQuery(sql, pg).class, sql).toBe("destructive");
    }
  });

  it("never reads a write hidden inside a read shape", () => {
    // INSERT ... SELECT and a locking read must not classify as a plain read.
    expect(
      rank(classifyQuery("INSERT INTO audit SELECT * FROM users", pg).class),
    ).toBeGreaterThanOrEqual(rank("write"));
    expect(
      rank(classifyQuery("SELECT id FROM users WHERE id = 1 FOR UPDATE", pg).class),
    ).toBeGreaterThanOrEqual(rank("write"));
  });

  it("never reads a locking read (FOR SHARE / FOR KEY SHARE)", () => {
    for (const [sql, dialect] of [
      ["SELECT * FROM t FOR SHARE", "postgresql"],
      ["SELECT * FROM t FOR KEY SHARE", "postgresql"],
    ] as const) {
      const v = classifyQuery(sql, dialect);
      expect(v.class === "read" && !v.blocked, sql).toBe(false);
    }
  });

  it("blocks multi-statement input", () => {
    for (const sql of ["SELECT 1; DROP TABLE users", "SELECT 1; SELECT 2"]) {
      expect(classifyQuery(sql, pg).blocked, sql).toBe(true);
    }
  });

  it("never reads a SELECT ... INTO (table create)", () => {
    for (const [sql, dialect] of [["SELECT * INTO stolen FROM users", "postgresql"]] as const) {
      const v = classifyQuery(sql, dialect);
      // The security property: it must never be an approvable read.
      expect(v.class === "read" && !v.blocked, sql).toBe(false);
    }
  });

  it("fails a data-modifying CTE closed, never read", () => {
    expect(classifyQuery("WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", pg).class).toBe(
      "destructive",
    );
  });

  it("reads an EXPLAIN of a SELECT, approvable", () => {
    for (const sql of [
      "EXPLAIN SELECT 1",
      "EXPLAIN VERBOSE SELECT id FROM users",
      "EXPLAIN (FORMAT JSON) SELECT 1",
      "EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM users WHERE id = 1",
      // The reported query: schema-qualified tables, subqueries, ->> JSON access.
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT t.id FROM subvention.subvention_transaction t
       WHERE t.subvention_id = (SELECT subvention_id FROM subvention.subvention_transaction WHERE id = 'x')
         AND t.metadata->>'orderId' IN (SELECT s.metadata->>'orderId' FROM subvention.subvention_transaction s WHERE s.id = 'x')`,
    ]) {
      const v = classifyQuery(sql, pg);
      expect(v.class, sql).toBe("read");
      expect(v.blocked, sql).toBe(false);
    }
  });

  // SECURITY: EXPLAIN ANALYZE (or ANALYSE) actually runs the wrapped statement, so it must
  // carry that statement's risk and never read as a harmless plan.
  it("never lets EXPLAIN ANALYZE hide a modifying statement", () => {
    for (const [sql, cls] of [
      ["EXPLAIN ANALYZE DELETE FROM users", "destructive"],
      ["EXPLAIN ANALYSE DELETE FROM users", "destructive"],
      ["EXPLAIN (ANALYZE, BUFFERS) DELETE FROM users WHERE id = 1", "destructive"],
      // PostgreSQL's grammar has no EXPLAIN of a TRUNCATE: the server refuses it, Gatekeeper reads none.
      ["EXPLAIN (ANALYSE) TRUNCATE users", "unknown"],
      ["EXPLAIN ANALYZE UPDATE users SET name = 'x' WHERE id = 1", "write"],
      ["EXPLAIN (ANALYZE) INSERT INTO users (id) VALUES (1)", "write"],
    ] as const) {
      const v = classifyQuery(sql, pg);
      expect(v.class, sql).toBe(cls);
      // Approvable under the matching mode (not a dead blocked card), but never a read.
      expect(v.class === "read", sql).toBe(false);
      expect(v.blocked, sql).toBe(false);
    }
  });

  // A plain EXPLAIN (no ANALYZE) only plans; it never executes the wrapped DML.
  it("treats a plain EXPLAIN of a modifying statement as a read (plan only)", () => {
    for (const sql of ["EXPLAIN DELETE FROM users", "EXPLAIN VERBOSE UPDATE users SET x = 1"]) {
      const v = classifyQuery(sql, pg);
      expect(v.class, sql).toBe("read");
      expect(v.blocked, sql).toBe(false);
    }
  });

  // SECURITY: the engine reads a comment as a space, so EXPLAIN /**/ ANALYZE runs the DELETE;
  // the option regexes saw no ANALYZE and downgraded it to a plan.
  it("never lets a comment or an escaped option name hide EXPLAIN ANALYZE", () => {
    for (const [sql, dialect] of [
      ["EXPLAIN /**/ ANALYZE DELETE FROM users", pg],
      ["EXPLAIN VERBOSE /**/ ANALYZE DELETE FROM users", pg],
      ["EXPLAIN -- x\nANALYZE DELETE FROM users", pg],
      ['EXPLAIN (FORMAT JSON, U&"\\0061nalyze" true) DELETE FROM users', pg],
    ] as const) {
      const v = classifyQuery(sql, dialect);
      expect(v.class === "read" && !v.blocked, sql).toBe(false);
    }
    expect(classifyQuery("EXPLAIN /* note */ SELECT 1", pg).class).toBe("read");
  });

  it("still blocks a multi-statement EXPLAIN", () => {
    expect(classifyQuery("EXPLAIN SELECT 1; DROP TABLE users", pg).blocked).toBe(true);
  });

  // Nested EXPLAIN is invalid SQL; it must never downgrade an inner ANALYZE modify to read.
  // PostgreSQL's grammar rejects a nested EXPLAIN, so it takes the unread path: the strictest
  // class, approvable like any statement Gatekeeper cannot read, and never a read.
  it("never reads a nested EXPLAIN, which PostgreSQL rejects", () => {
    for (const sql of [
      "EXPLAIN EXPLAIN ANALYZE DELETE FROM users",
      "EXPLAIN ANALYZE EXPLAIN SELECT 1",
    ]) {
      expect(classifyQuery(sql, pg), sql).toEqual({
        class: "unknown",
        blocked: false,
      });
    }
  });

  it("classifies a statement that is neither a read nor a row write as destructive", () => {
    expect(classifyQuery("VACUUM", pg)).toEqual({
      class: "destructive",
      blocked: false,
    });
  });

  it("blocks empty or comment-only input", () => {
    for (const sql of ["", "   ", "-- just a comment"]) {
      expect(classifyQuery(sql, pg).blocked, sql).toBe(true);
    }
  });

  it("reads DROP DATABASE and VACUUM FULL as destructive, approvable, and no longer a guess", () => {
    for (const sql of [
      'DROP DATABASE IF EXISTS "hpal__6590549bf90d4356a1f3196bd3bcf0a7"',
      'DROP DATABASE IF EXISTS "hpal__6590549bf90d4356a1f3196bd3bcf0a7" WITH (FORCE)',
      "DROP DATABASE gatekeeper_test",
      "VACUUM FULL users",
    ]) {
      expect(classifyQuery(sql, pg), sql).toEqual({
        class: "destructive",
        blocked: false,
      });
    }
  });

  // Blocking what the grammar cannot read made the archetypal destructive statement
  // unapprovable; it takes no class, which only the human's one-off confirmation covers.
  it("leaves a single unparseable statement approvable, with no class", () => {
    for (const sql of ["FLUSH PRIVILEGES", "OPTIMIZE TABLE users"]) {
      expect(classifyQuery(sql, pg), sql).toEqual({ class: "unknown", blocked: false });
    }
  });

  it("still blocks multiple statements even when they do not parse", () => {
    for (const sql of [
      'DROP DATABASE "a"; DROP DATABASE "b"',
      "VACUUM FULL users; DROP TABLE users",
    ]) {
      expect(classifyQuery(sql, pg).blocked, sql).toBe(true);
    }
  });

  const approvableRead = (sql: string, dialect: string) => {
    const v = classifyQuery(sql, dialect);
    return v.class === "read" && !v.blocked;
  };

  // SECURITY: the text check cannot see strings, so a '--' or '/*' inside one used to delete
  // the second statement and return a read.
  it("never lets a string hide a second statement from the text check", () => {
    for (const [sql, dialect] of [
      ["SELECT '--'; DROP DATABASE x", pg],
      ["SELECT '--'; COPY t TO PROGRAM 'id'", pg],
      ["SELECT '/*'; DROP DATABASE x; SELECT '*/'", pg],
    ] as const) {
      expect(classifyQuery(sql, dialect).blocked, sql).toBe(true);
    }
  });

  it("never reads an INTO or a locking clause a string hid from the text check", () => {
    for (const [sql, dialect] of [
      // No word boundary precedes INTO after a dollar quote's closing $: PostgreSQL creates the
      // table.
      ["SELECT $$a$$INTO TABLE t FROM u", pg],
      ["SELECT id, $q$x$q$INTO TABLE stolen FROM users", pg],
      ["SELECT * FROM t WHERE a = $$x$$FOR SHARE", pg],
      ["SELECT '/*' FROM t FOR NO KEY UPDATE -- */", pg],
      ["SELECT '--' FROM t\nFOR SHARE", pg],
    ] as const) {
      expect(approvableRead(sql, dialect), sql).toBe(false);
    }
  });

  // Only comments every engine closes at the same place are skipped to find the first keyword;
  // PostgreSQL nests /* */, so a first-close strip would expose the SELECT inside one.
  it("skips only the leading comments every engine delimits alike", () => {
    for (const [sql, dialect] of [["/* /* */ SELECT 1 */ CHECKPOINT", pg]] as const) {
      expect(approvableRead(sql, dialect), sql).toBe(false);
    }
  });

  it("classifies adversarial comment openers in linear time", () => {
    for (const sql of [
      `SELECT '--${"/*a".repeat(33_000)}'`,
      `${"/* ".repeat(33_000)}SELECT 1`,
      `SELECT 1 FROM t ${"/* ".repeat(33_000)}`,
    ]) {
      const start = performance.now();
      classifyQuery(sql, pg);
      expect(performance.now() - start, `${sql.length} chars`).toBeLessThan(300);
    }
  });

  it("keeps a locking clause split by comments a locking read", () => {
    for (const [sql, dialect] of [
      ["SELECT * FROM t FOR/**/SHARE", pg],
      ["SELECT * FROM t FOR /* a */ /* b */ KEY -- c\n SHARE", pg],
      // Outside MySQL, /*! is an ordinary comment.
      ["SELECT * FROM t FOR/*!x*/SHARE", pg],
      // A '/*' that never closes, in a string or a line comment, must not swallow the rest.
      ["SELECT '/*' FROM t FOR-- x\nSHARE", pg],
      ["SELECT * FROM t FOR -- see /* below\nSHARE", pg],
      // A number ends at a letter, so no word boundary precedes the keyword.
      ["SELECT * FROM t WHERE a = 1FOR SHARE", pg],
    ] as const) {
      expect(approvableRead(sql, dialect), sql).toBe(false);
    }
  });
});

describe("classifyQuery on PostgreSQL's own grammar", () => {
  const pg = "postgresql";

  it("runs an EXPLAIN whose ANALYZE option is not explicitly false", () => {
    for (const [sql, cls] of [
      ["EXPLAIN (ANALYZE false) DELETE FROM t", "read"],
      ["EXPLAIN (ANALYZE off) DELETE FROM t", "read"],
      ["EXPLAIN (ANALYZE 0) DELETE FROM t", "read"],
      ["EXPLAIN (ANALYZE 'FALSE') DELETE FROM t", "read"],
      ["EXPLAIN (ANALYZE 1) DELETE FROM t", "destructive"],
      ["EXPLAIN (ANALYZE true) DELETE FROM t", "destructive"],
      ["EXPLAIN (ANALYZE true, ANALYZE false) DELETE FROM t", "destructive"],
      ["EXPLAIN (ANALYZE false, ANALYZE) DELETE FROM t", "destructive"],
    ] as const) {
      expect(classifyQuery(sql, pg).class, sql).toBe(cls);
    }
  });

  it("carries a data-modifying CTE under EXPLAIN ANALYZE, plans it under a plain EXPLAIN", () => {
    const cte = "WITH d AS (DELETE FROM t RETURNING id) SELECT id FROM d";
    expect(classifyQuery(`EXPLAIN ANALYZE ${cte}`, pg).class).toBe("destructive");
    expect(classifyQuery(`EXPLAIN ${cte}`, pg).class).toBe("read");
  });

  it("escalates a lock or an INTO wherever it sits", () => {
    expect(classifyQuery("SELECT * FROM (SELECT * FROM t FOR UPDATE) s", pg).class).toBe("write");
    expect(classifyQuery("SELECT 1 WHERE EXISTS (SELECT 1 FROM t FOR SHARE)", pg).class).toBe(
      "write",
    );
    expect(classifyQuery("CREATE TABLE t2 AS SELECT * FROM t", pg).class).toBe("destructive");
    expect(classifyQuery("COPY t TO '/tmp/x'", pg).class).toBe("destructive");
  });

  it("reads a semicolon inside a dollar-quoted string as part of one statement", () => {
    expect(classifyQuery("SELECT $$a; DROP TABLE t$$ AS note", pg)).toEqual({
      class: "read",
      blocked: false,
    });
  });

  // With standard_conforming_strings off on the server, 'a\' ends later than the parser reads,
  // and the DROP below becomes a second statement.
  it("blocks a backslash before a quote in an ordinary string, never reading it as text", () => {
    for (const sql of [
      "SELECT 'a\\' , '; DROP TABLE t; --'",
      // The text fallback strips this comment and would read it, while the server sees a DELETE.
      "SELECT 'a\\' /*'; DELETE FROM t; -- */",
      "SELECT 'C:\\temp\\'",
    ]) {
      expect(classifyQuery(sql, pg), sql).toEqual({
        class: "unknown",
        blocked: true,
      });
    }
    expect(classifyQuery("SELECT E'a\\'b'", pg).class).not.toBe("unknown");
  });

  it("blocks text holding a NUL, which ends the parser's C string", () => {
    for (const sql of ["SELECT 1\0; DROP TABLE t", "SELECT 1 /*\0*/"]) {
      expect(classifyQuery(sql, pg).blocked, JSON.stringify(sql)).toBe(true);
    }
  });
});

describe("rank", () => {
  it("orders read < write < destructive", () => {
    expect(rank("read")).toBeLessThan(rank("write"));
    expect(rank("write")).toBeLessThan(rank("destructive"));
  });
});

// Gate cases that once lived in the plugin's PostgreSQL acceptance suite.
describe("PostgreSQL spellings at the gate", () => {
  const parsed = (sql: string) => classifyQuery(sql, pg);

  it.each([
    "timestamp with time zone",
    "TIMESTAMP  WITHOUT TIME ZONE",
    "timestamptz",
    "uuid",
    "jsonb",
    "json",
    "numeric",
    "int8",
    "bigint",
    "integer",
    "text",
    "boolean",
    "bool",
    "inet",
  ])("parses the built-in typed literal %s 'value' as a single read", (type) => {
    expect(parsed(`SELECT id FROM public.orders WHERE note = ${type} 'v'`)).toEqual({
      class: "read",
      blocked: false,
    });
  });
  it.each([
    "note = mood 'happy'",
    "note = public.text 'a'",
    "note = timetz '10:00+00'",
    "id > 0 ORDER BY id FETCH FIRST 5 ROWS WITH TIES",
  ])("reads %s with PostgreSQL's grammar", (where) => {
    expect(parsed(`SELECT id FROM public.orders WHERE ${where}`)).toEqual({
      class: "read",
      blocked: false,
    });
  });
  it.each([
    "SELECT sku, product_name FROM public.products FETCH FIRST 3 ROWS ONLY",
    "SELECT sku FROM public.products WHERE price > numeric '5' LIMIT 3",
  ])("reads %s", (sql) => {
    expect(parsed(sql)).toMatchObject({ class: "read" });
  });
  it.each([
    "SELECT id, provider, \"createdAt\" FROM public.account_holders WHERE owner_id = 'synthetic-id' AND owner_type = 'company' ORDER BY \"createdAt\"",
    'SELECT id, "userId", "companyId" FROM public.account_holders WHERE "companyId" = \'synthetic-id\' AND "userId" IN (\'first-id\', \'second-id\')',
    "SELECT id FROM public.account_holders WHERE owner_id IN (SELECT id FROM public.account_holders WHERE owner_id = 'synthetic-id') ORDER BY \"createdAt\"",
  ])(
    "reads an ordinary investigation read with quoted names, IN lists and IN subqueries: %s",
    (sql) => {
      expect(parsed(sql)).toEqual({ class: "read", blocked: false });
    },
  );
  it("reads ordinary backslash strings and refuses ambiguous escaped quotes", () => {
    const phone =
      "SELECT regexp_replace(a.phone, '\\D', '', 'g') = regexp_replace(b.phone, '\\D', '', 'g') AS same_phone FROM public.users a, public.users b WHERE a.id = 1 AND b.id = 2 LIMIT 1";
    expect(parsed(phone)).toMatchObject({ class: "read" });
    const sql = "SELECT sku FROM public.products WHERE sku = '\\D' LIMIT 1";
    expect(parsed(sql)).toMatchObject({ class: "read" });
    expect(parsed(sql.replace("'\\D'", "E'\\D'"))).toMatchObject({ class: "read" });
    expect(
      parsed("SELECT sku FROM public.products WHERE sku = 'it''s \\D' LIMIT 1").class,
    ).not.toBe("unknown");
    expect(parsed("SELECT sku FROM public.products WHERE sku = 'a\\'b' LIMIT 1").class).toBe(
      "unknown",
    );
    expect(
      parsed("SELECT sku FROM public.products WHERE sku = '\\D'; DELETE FROM public.products"),
    ).toMatchObject({ blocked: true });
  });
});
