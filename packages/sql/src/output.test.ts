import { describe, expect, it } from "vitest";
import { analyzeOutput, textSchema } from "./output";

type Live = Record<string, string[]> | null;
// Null live columns mean SQL text alone. Null names mean the statement did not parse.
type Case = [sql: string, live: Live, names: string[] | null, complete: boolean | null];

const lookup = (live: Live) =>
  live
    ? (ref: { schema: string | null; name: string }) =>
        live[ref.schema ? `${ref.schema}.${ref.name}` : ref.name] ?? null
    : undefined;

function check(cases: Case[]): void {
  for (const [sql, live, names, complete] of cases) {
    const out = analyzeOutput(sql, "postgresql", lookup(live));
    if (names === null) {
      expect(out, sql).toBeNull();
      continue;
    }
    expect(out, sql).not.toBeNull();
    expect(new Set(out?.names), sql).toEqual(new Set(names));
    expect(out?.complete, sql).toBe(complete);
  }
}

describe("analyzeOutput", () => {
  it("leaves out what the statement only filters, joins, groups or orders on", () => {
    check([
      ["SELECT id FROM crm.people WHERE profile->>'email' IS NOT NULL", null, ["id"], true],
      ["SELECT id FROM t WHERE note = 'john@doe.com'", null, ["id"], true],
      ["SELECT p.id FROM people p JOIN contacts c ON c.email = p.email", null, ["id"], true],
      ["SELECT p.id FROM people p JOIN contacts c USING (email)", null, ["id"], true],
      ["SELECT id FROM people GROUP BY id, email", null, ["id"], true],
      ["SELECT id FROM people GROUP BY id HAVING min(email) IS NOT NULL", null, ["id"], true],
      ["SELECT id FROM people ORDER BY email LIMIT 5 OFFSET 2", null, ["id"], true],
    ]);
  });

  it("returns no content for a predicate, a count, a window's partition or an aggregate's filter", () => {
    check([
      [
        "SELECT row_number() OVER (PARTITION BY email ORDER BY phone) AS n FROM people",
        null,
        ["n"],
        true,
      ],
      ["SELECT min(id) FILTER (WHERE email IS NOT NULL) AS v FROM people", null, ["id", "v"], true],
      [
        "SELECT string_agg(id::text, ',' ORDER BY email) AS ids FROM people",
        null,
        ["id", "ids"],
        true,
      ],
      ["SELECT email IS NOT NULL FROM people", null, [], true],
      ["SELECT email = 'known@example.invalid' AS matches FROM people", null, ["matches"], true],
      // The label the agent sees still reads as personal, so it is a name like any other.
      ["SELECT email IS NOT NULL AS has_email FROM people", null, ["has_email"], true],
      ["SELECT NOT (email = 'known@example.invalid') AS ok FROM people", null, ["ok"], true],
      ["SELECT email IS NOT NULL AND phone IS NOT NULL AS ok FROM people", null, ["ok"], true],
      [
        "SELECT EXISTS (SELECT email FROM people WHERE phone IS NOT NULL) AS present",
        null,
        ["present"],
        true,
      ],
      ["SELECT count(email) AS n FROM people", null, ["n"], true],
      ["SELECT count(DISTINCT email) AS n FROM people", null, ["n"], true],
      [
        "SELECT CASE WHEN email IS NOT NULL THEN id ELSE 0 END AS v FROM people",
        null,
        ["id", "v"],
        true,
      ],
      [
        "SELECT CASE email WHEN 'known@example.invalid' THEN id ELSE 0 END AS v FROM people",
        null,
        ["id", "v"],
        true,
      ],
    ]);
  });

  it("returns nothing for a write without RETURNING or a SELECT that stores its rows", () => {
    check([
      ["UPDATE people SET email = 'known@example.invalid' WHERE phone = '123'", null, [], true],
      ["INSERT INTO people (email) VALUES ('known@example.invalid')", null, [], true],
      ["INSERT INTO archive (email) SELECT email FROM people", null, [], true],
      ["SELECT email INTO staging_copy FROM people", null, [], true],
      ["CREATE TABLE staging_copy AS SELECT email FROM people", null, [], true],
      ["CREATE VIEW people_v AS SELECT email FROM people", null, [], true],
      ["DELETE FROM people WHERE email IS NOT NULL", null, [], true],
    ]);
  });

  it("traces what the projection returns to its labels and sources", () => {
    check([
      ["SELECT id, email FROM people", null, ["id", "email"], true],
      ["SELECT p.email, p.phone FROM crm.people p", null, ["email", "phone"], true],
      [
        "SELECT email AS contact, name AS company_name FROM people",
        null,
        ["email", "contact", "name", "company_name"],
        true,
      ],
      [
        'SELECT p."Email" AS "Contact Email" FROM crm.people p',
        null,
        ["Email", "Contact Email"],
        true,
      ],
      ["SELECT min(email) AS v FROM people", null, ["email", "v"], true],
      ["SELECT lower(email) AS v FROM people", null, ["email", "v"], true],
      ["SELECT email || ':' || phone AS v FROM people", null, ["email", "phone", "v"], true],
      [
        "SELECT CASE WHEN id > 0 THEN email ELSE phone END AS v FROM people",
        null,
        ["email", "phone", "v"],
        true,
      ],
      [
        "SELECT (SELECT c.email FROM contacts c WHERE c.phone = p.phone) AS contact FROM people p",
        null,
        ["email", "contact"],
        true,
      ],
      [
        "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY salary) AS v FROM people",
        null,
        ["salary", "v"],
        true,
      ],
      [
        "SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY salary) AS v FROM people",
        null,
        ["salary", "v"],
        true,
      ],
      [
        "SELECT lag(email) OVER (ORDER BY id) AS previous FROM people",
        null,
        ["email", "previous"],
        true,
      ],
      ["SELECT 'known@example.invalid' AS email FROM people", null, ["email"], true],
    ]);
  });

  it("reads the keys a returned JSON accessor takes", () => {
    check([
      ["SELECT profile->>'email' AS e FROM people", null, ["profile", "email", "e"], true],
      [
        "SELECT profile#>>'{contact,email}' AS e FROM people",
        null,
        ["profile", "contact", "email", "e"],
        true,
      ],
      ["SELECT profile['email'] FROM crm.people", null, ["profile", "email"], true],
    ]);
  });

  // Only a function's own semantics tell a path from a key or a value: a JSON call reads no
  // literal and returns an untraced value that keeps its arguments' names.
  it("leaves what a JSON function returns untraced", () => {
    check([
      [
        "SELECT jsonb_extract_path_text(profile, 'email') AS e FROM people",
        null,
        ["profile", "e"],
        false,
      ],
      [
        "SELECT json_build_object('contact', email) AS payload FROM people",
        null,
        ["email", "payload"],
        false,
      ],
      [
        "SELECT json_build_array(id, email) AS payload FROM people",
        null,
        ["id", "email", "payload"],
        false,
      ],
    ]);
  });

  it("returns every value another function puts in its result", () => {
    check([
      ["SELECT string_agg(id::text, email) AS v FROM people", null, ["id", "email", "v"], true],
      ["SELECT array_agg(email) AS x FROM people", null, ["email", "x"], true],
    ]);
  });

  it("keeps quoted PostgreSQL names that differ only by case apart", () => {
    check([
      [
        'SELECT s."value" FROM (SELECT id AS "Value", email AS "value" FROM people) s',
        null,
        ["email", "value"],
        true,
      ],
      [
        'SELECT "x".v FROM (SELECT id AS v FROM a) AS "X" CROSS JOIN (SELECT email AS v FROM b) AS "x"',
        null,
        ["email", "v"],
        true,
      ],
      [
        'WITH "X" AS (SELECT email AS v FROM people), "x" AS (SELECT id AS v FROM people) SELECT v FROM "X"',
        null,
        ["email", "v"],
        true,
      ],
    ]);
  });

  it("follows the name PostgreSQL gives an unaliased expression, else stays unknown", () => {
    check([
      ["SELECT s.lower FROM (SELECT lower(email) FROM people) s", null, ["email", "lower"], true],
      ["WITH x AS (SELECT min(email) FROM people) SELECT min FROM x", null, ["email", "min"], true],
      ["SELECT s.email FROM (SELECT email::text FROM people) s", null, ["email"], true],
      // A quoted function keeps its case in the name PostgreSQL gives its result.
      ['SELECT s."F" FROM (SELECT public."F"(email) FROM people) s', null, ["email", "F"], true],
    ]);
  });

  it("treats a quoted or qualified function named not as a function", () => {
    check([['SELECT public."not"(email) AS v FROM people', null, ["email", "v"], true]]);
  });

  it("returns a USING key once, holding either side's value", () => {
    check([
      [
        "SELECT k FROM (SELECT code AS k FROM firms) a FULL JOIN (SELECT email AS k FROM people) b USING (k)",
        null,
        ["code", "email", "k"],
        true,
      ],
      [
        "SELECT s.c FROM (SELECT * FROM a FULL JOIN b USING (id)) s(a, b, c)",
        { a: ["id", "code"], b: ["id", "email"] },
        ["email", "c"],
        true,
      ],
      // The keys come first, in USING order, then each side's remaining columns.
      [
        "SELECT s.b FROM (SELECT * FROM a JOIN b USING (id)) s(a, b, c)",
        { a: ["email", "id"], b: ["id", "code"] },
        ["email", "b"],
        true,
      ],
      [
        "SELECT s.c FROM (SELECT * FROM a JOIN b USING (id, code)) s(a, b, c, d)",
        { a: ["email", "code", "id"], b: ["id", "code", "phone"] },
        ["email", "c"],
        true,
      ],
      // NATURAL joins on the names both sides share, here id: c is b's email.
      [
        "SELECT s.c FROM (SELECT * FROM a NATURAL JOIN b) s(a, b, c)",
        { a: ["id", "code"], b: ["id", "email"] },
        ["c", "email"],
        true,
      ],
      [
        "SELECT a.* FROM a NATURAL JOIN b",
        { a: ["id", "email"], b: ["id"] },
        ["id", "email"],
        true,
      ],
      // JOIN binds tighter than the comma: a stays first, then the joined b and c.
      [
        "SELECT s.a FROM (SELECT * FROM a, b JOIN c USING (id)) s(a, b, c, d)",
        { a: ["email"], b: ["code", "id"], c: ["id", "phone"] },
        ["email", "a"],
        true,
      ],
    ]);
  });

  it("expands a star or a whole row only over the relations it names, with live columns", () => {
    check([
      ["SELECT * FROM people", { people: ["id", "email"] }, ["id", "email"], true],
      [
        "SELECT * FROM people p JOIN firms f ON p.company_id = f.id",
        { people: ["id", "email", "company_id"], firms: ["id", "company_name"] },
        ["id", "email", "company_id", "company_name"],
        true,
      ],
      [
        "SELECT p.* FROM people p JOIN firms f ON p.company_id = f.id",
        { people: ["id", "email"], firms: ["id", "company_name"] },
        ["id", "email"],
        true,
      ],
      ["SELECT p.* FROM crm.people p", { "crm.people": ["id", "email"] }, ["id", "email"], true],
      ["SELECT * FROM people", null, [], false],
      ["SELECT count(*) AS n FROM people", { people: ["id", "email"] }, ["n"], true],
      ["SELECT p FROM people p", { people: ["id", "email"] }, ["p", "id", "email"], true],
      ["SELECT p FROM people p", null, ["p"], false],
      ["SELECT p FROM people p", { people: ["id", "p", "email"] }, ["p"], true],
      [
        "SELECT row_to_json(p) AS record FROM people p",
        { people: ["id", "email"] },
        ["id", "email", "record"],
        false,
      ],
    ]);
  });

  it("follows CTEs, derived tables and positional renames to what the outer projection keeps", () => {
    check([
      ["WITH x AS (SELECT email, id FROM people) SELECT id FROM x", null, ["id"], true],
      ["WITH x AS (SELECT email AS e, id FROM people) SELECT e FROM x", null, ["email", "e"], true],
      ["WITH unused AS (SELECT email FROM people) SELECT id FROM firms", null, ["id"], true],
      [
        "WITH x(company_name) AS (SELECT name FROM firms) SELECT company_name FROM x",
        null,
        ["name", "company_name"],
        true,
      ],
      [
        "WITH x(a, b) AS (SELECT id, email FROM people) SELECT b FROM x",
        null,
        ["email", "b"],
        true,
      ],
      ["SELECT f.b FROM (SELECT id, email FROM people) f(a, b)", null, ["email", "b"], true],
      [
        "SELECT f.b FROM (SELECT * FROM people) f(a, b)",
        { people: ["id", "email"] },
        ["email", "b"],
        true,
      ],
      ["SELECT f.b FROM (SELECT * FROM people) f(a, b)", null, ["b"], false],
      [
        "SELECT f.a FROM (SELECT * FROM people) f(a, b)",
        { people: ["email", "id"] },
        ["email", "a"],
        true,
      ],
      ["SELECT s.e FROM (SELECT email AS e, phone FROM people) s", null, ["email", "e"], true],
      // A column passed through a star keeps its own name, so naming it is enough.
      ["SELECT s.id FROM (SELECT * FROM people) s", null, ["id"], true],
      ["SELECT (SELECT p.email) AS contact FROM people p", null, ["email", "contact"], true],
      ["SELECT (SELECT p.id FROM firms p) AS v FROM people p", null, ["id", "v"], true],
      [
        "SELECT l.e FROM people p CROSS JOIN LATERAL (SELECT p.email AS e) l",
        null,
        ["email", "e"],
        true,
      ],
      ["SELECT a FROM people p(a, b)", { people: ["email", "id"] }, ["email", "a"], true],
      // PostgreSQL names a VALUES list's columns column1, column2...
      [
        "SELECT v.x FROM people p CROSS JOIN LATERAL (VALUES (p.email)) v(x)",
        null,
        ["email", "x", "column1"],
        true,
      ],
      [
        "WITH x AS (UPDATE billing.firms SET company_name = 'ACME' RETURNING id) SELECT * FROM x",
        null,
        ["id"],
        true,
      ],
    ]);
  });

  it("labels a set operation by its first branch and drops what EXCEPT removes", () => {
    check([
      [
        "SELECT email AS contact FROM a UNION SELECT phone AS ignored_alias FROM b",
        null,
        ["email", "phone", "contact"],
        true,
      ],
      ["SELECT id FROM a UNION ALL SELECT id AS email FROM b", null, ["id"], true],
      [
        "SELECT email AS contact FROM a INTERSECT SELECT phone AS ignored_alias FROM b",
        null,
        ["email", "phone", "contact"],
        true,
      ],
      ["SELECT id FROM a EXCEPT SELECT email FROM b", null, ["id"], true],
      [
        "SELECT id FROM a EXCEPT SELECT email FROM b UNION SELECT phone AS ignored_alias FROM c",
        null,
        ["id", "phone"],
        true,
      ],
      // INTERSECT binds tighter, so c belongs to the subtracted operand.
      [
        "SELECT id FROM a EXCEPT SELECT phone FROM b INTERSECT SELECT email FROM c",
        null,
        ["id"],
        true,
      ],
      [
        "SELECT s.contact FROM (SELECT email AS contact, id FROM a UNION ALL SELECT phone AS other, id FROM b) s",
        null,
        ["email", "phone", "contact"],
        true,
      ],
    ]);
  });

  it("returns what RETURNING names, over the write's target", () => {
    check([
      ["INSERT INTO people (id) VALUES (1) RETURNING email", null, ["email"], true],
      [
        "UPDATE people SET phone = '123' WHERE id = 1 RETURNING email AS contact",
        null,
        ["email", "contact"],
        true,
      ],
      ["DELETE FROM people WHERE phone IS NOT NULL RETURNING email", null, ["email"], true],
      [
        "UPDATE people SET phone = '123' RETURNING *",
        { people: ["id", "email", "phone"] },
        ["id", "email", "phone"],
        true,
      ],
      [
        "UPDATE people p SET id = 1 FROM firms f WHERE p.company_id = f.id RETURNING p.*",
        { people: ["id", "email"], firms: ["id", "company_name"] },
        ["id", "email"],
        true,
      ],
    ]);
  });

  it("marks output it cannot trace as incomplete, keeping what it could", () => {
    check([
      ["WITH RECURSIVE x AS (SELECT 1 UNION ALL SELECT 1 FROM x) SELECT * FROM x", null, [], false],
      ["CALL p(1)", null, [], false],
      ["SELECT * FROM generate_series(1, 3)", null, ["generate_series"], false],
      [
        "SELECT p.email, f.* FROM people p, my_func() f",
        { people: ["id", "email"] },
        ["email", "f"],
        false,
      ],
      // Naming a field does not say what a function body put in it.
      ["SELECT f.v FROM my_func() f", null, ["v"], false],
      ["SELECT f.id FROM my_func() f", null, ["id"], false],
      ["SELECT 1 FROM (SELECT * FROM people) x", null, [], true],
      [
        "SELECT s.known_slot FROM (SELECT 1 AS known_slot, p.* FROM people p) s",
        null,
        ["known_slot"],
        true,
      ],
      // PostgreSQL's tree holds the parenthesized branch as an operand like any other.
      [
        "SELECT id FROM people UNION ALL (SELECT email FROM contacts ORDER BY email LIMIT 1)",
        null,
        ["id", "email"],
        true,
      ],
    ]);
  });

  it("recursion moves values between columns, so a recursive CTE's output stays unknown", () => {
    check([
      [
        "WITH RECURSIVE x(a, b, n) AS (SELECT email, id, 1 FROM people UNION ALL SELECT b, a, n + 1 FROM x WHERE n < 2) SELECT b FROM x",
        null,
        ["b", "email", "a", "id", "n"],
        false,
      ],
    ]);
  });

  // PostgreSQL's grammar reads what node-sql-parser could not; only text it rejects, or whose
  // strings depend on a server setting, stays unread.
  it("returns null only when PostgreSQL's grammar cannot read the statement", () => {
    check([
      [
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1 RETURNING email",
        null,
        ["email"],
        true,
      ],
      // A plan's rows are not traced.
      ["EXPLAIN SELECT email FROM t", null, [], false],
      ["VALUES ('a@b.co')", null, ["column1"], true],
      ["WITH d AS (DELETE FROM t RETURNING email) SELECT count(*) FROM d", null, ["count"], true],
      ["SELECT email FROM", null, null, null],
      ["SELECT 'a\\' AS e FROM t", null, null, null],
    ]);
  });
});

describe("textSchema", () => {
  it("flags only what the statement returns, never what it filters on or the values it carries", () => {
    expect(
      textSchema("SELECT id FROM crm.people WHERE profile->>'email' IS NOT NULL", "postgresql"),
    ).toEqual({
      tables: ["crm.people"],
      pii: [],
      client: [],
      sources: [],
      own: [],
      complete: true,
    });
    expect(textSchema("SELECT id FROM t WHERE note = 'john@doe.com'", "postgresql")).toMatchObject({
      pii: [],
      client: [],
    });
    expect(
      textSchema(
        "SELECT c.email, c.company_name FROM crm.customers c WHERE c.phone = '+33 6 12 34 56 78'",
        "postgresql",
      ),
    ).toMatchObject({ pii: ["email"], client: ["company_name"], complete: true });
  });

  it("cannot see the columns behind a star from the text alone", () => {
    expect(textSchema("SELECT * FROM crm.people", "postgresql")).toMatchObject({
      pii: [],
      complete: false,
    });
  });

  it("is null when the statement does not parse", () => {
    expect(textSchema("this is not a query at all !@#", "postgresql")).toBeNull();
  });
});

describe("analyzeOutput, round 1 of the cross-review", () => {
  const live = {
    people: ["id", "email", "phone"],
    orders: ["id", "total"],
    firms: ["id", "company_name"],
    "db.sch.people": ["id", "email"],
  };

  it("follows what SET or the inserted row puts in a column RETURNING hands back", () => {
    check([
      ["UPDATE people SET memo = email RETURNING memo", null, ["memo", "email"], true],
      [
        "UPDATE people p SET memo = c.email FROM contacts c WHERE c.id = p.id RETURNING p.memo",
        null,
        ["memo", "email"],
        true,
      ],
      [
        "INSERT INTO archive (memo) VALUES ('x') ON CONFLICT (id) DO UPDATE SET memo = EXCLUDED.memo || archive.phone RETURNING memo",
        null,
        ["memo", "phone"],
        true,
      ],
      // A value the agent typed into the row adds nothing it did not know.
      ["INSERT INTO archive (memo, id) VALUES ('x', 1) RETURNING memo", null, ["memo"], true],
      // EXCLUDED is the row the upsert tried to insert, here an email.
      [
        "INSERT INTO archive (memo) SELECT email FROM people ON CONFLICT (id) DO UPDATE SET other = EXCLUDED.memo RETURNING other",
        { archive: ["id", "memo", "other"] },
        ["other", "memo", "email"],
        true,
      ],
      // Every SET reads the row as it was: other gets the old memo, never the new email.
      [
        "UPDATE people SET memo = email, other = memo RETURNING other",
        { people: ["id", "email", "memo", "other"] },
        ["other", "memo"],
        true,
      ],
    ]);
  });

  it("leaves a FROM item it does not model unknown instead of dropping it", () => {
    check([
      [
        "SELECT * FROM firms f JOIN (people p JOIN orders o ON o.id = p.id) ON f.id = p.id",
        live,
        ["id", "company_name", "email", "phone", "total"],
        true,
      ],
      [
        "SELECT p.* FROM firms f JOIN (people p JOIN orders o ON o.id = p.id) ON f.id = p.id",
        live,
        ["id", "email", "phone"],
        true,
      ],
      [
        "SELECT * FROM firms f, jsonb_to_recordset(f.data) AS x(email text)",
        live,
        ["id", "company_name", "email", "data"],
        false,
      ],
    ]);
  });

  it("stops expanding stars over stars past any real table's width, and never throws", () => {
    const ctes = ["c0 AS (SELECT 1 AS a, 2 AS b)"];
    for (let i = 1; i <= 24; i++) ctes.push(`c${i} AS (SELECT * FROM c${i - 1} x, c${i - 1} y)`);
    const sql = `WITH ${ctes.join(", ")} SELECT * FROM c24`;
    expect(analyzeOutput(sql, "postgresql")).toEqual({
      names: [],
      aliases: [],
      own: [],
      sources: [],
      complete: false,
    });
    expect(
      analyzeOutput(sql.replace("SELECT * FROM c24", "SELECT 1 FROM c24"), "postgresql"),
    ).toEqual({
      names: [],
      aliases: [],
      own: [],
      sources: [],
      complete: true,
    });
  });
});

describe("analyzeOutput, round 2 of the cross-review", () => {
  it("joins a parenthesized join as one table, keeping its own column order", () => {
    check([
      [
        "SELECT s.x FROM (SELECT * FROM a JOIN (b JOIN c USING (id)) ON a.id = b.id) s(x, y, z, w)",
        { a: ["email", "id"], b: ["id", "code"], c: ["id"] },
        ["x", "email"],
        true,
      ],
      [
        "SELECT s.c FROM (SELECT * FROM p JOIN (q JOIN r USING (email)) USING (id)) s(a, b, c, d)",
        { p: ["id", "code"], q: ["id", "email"], r: ["email", "n"] },
        ["c", "email"],
        true,
      ],
      [
        "SELECT q.* FROM p JOIN (q JOIN r USING (email)) USING (id)",
        { p: ["id", "code"], q: ["id", "email"], r: ["email", "n"] },
        ["id", "email"],
        true,
      ],
    ]);
  });

  it("spreads what an unlisted star or an unplaced value may put across the columns it may reach", () => {
    check([
      [
        "INSERT INTO archive (a, b) SELECT *, email FROM people ON CONFLICT (id) DO UPDATE SET a = EXCLUDED.b RETURNING a",
        { archive: ["id", "a", "b"] },
        ["a", "b", "email"],
        false,
      ],
      [
        "INSERT INTO archive VALUES (1, (SELECT email FROM people LIMIT 1)) RETURNING memo",
        null,
        ["memo", "email"],
        false,
      ],
      // A row of values the agent typed carries nothing it did not know.
      ["INSERT INTO archive VALUES (1, 'x') RETURNING memo", null, ["memo"], true],
    ]);
  });

  it("keeps an outer column a name may belong to, as a possibility only", () => {
    check([
      [
        "SELECT (SELECT x FROM t2 LIMIT 1) AS y FROM (SELECT email AS x FROM people) s",
        null,
        ["x", "email", "y"],
        false,
      ],
      [
        "SELECT (SELECT x FROM t2 LIMIT 1) AS y FROM (SELECT email AS x FROM people) s",
        { t2: ["x"] },
        ["x", "y"],
        true,
      ],
    ]);
  });

  it("tells RETURNING's old row from its new one, and a qualifier that names nothing from a column", () => {
    const live = { people: ["id", "email", "memo"] };
    check([
      ["UPDATE people SET memo = email RETURNING new.memo", live, ["memo", "email"], true],
      ["UPDATE people SET memo = email RETURNING old.memo", live, ["memo"], true],
      ["UPDATE people SET memo = email RETURNING *", live, ["id", "email", "memo"], true],
      ["SELECT zz.email FROM people p", null, ["email"], false],
    ]);
  });
});

describe("analyzeOutput, keys read from a document returned whole", () => {
  const users = { users: ["id", "profile"] };

  it("adds them when the document is returned, never when only another column is", () => {
    const sql = "SELECT profile FROM users WHERE profile->>'email' IS NOT NULL";
    check([
      [sql, null, ["profile", "email"], true],
      [sql, users, ["profile", "email"], true],
      ["SELECT id FROM users WHERE profile->>'email' IS NOT NULL", users, ["id"], true],
      [
        "SELECT * FROM users WHERE profile->>'email' IS NOT NULL",
        users,
        ["id", "profile", "email"],
        true,
      ],
      ["SELECT * FROM users WHERE profile->>'email' IS NOT NULL", null, ["email"], false],
      [
        "SELECT u FROM users u WHERE u.profile->>'email' IS NOT NULL",
        users,
        ["u", "id", "profile", "email"],
        true,
      ],
      [
        "SELECT u.profile FROM users u JOIN contacts c ON c.mail = u.profile->>'email'",
        null,
        ["profile", "email"],
        true,
      ],
    ]);
  });

  it("adds them only from the same table's column, never another table's of the same name", () => {
    const live = { a: ["id", "profile"], b: ["id", "profile"] };
    const other =
      "SELECT a.profile FROM a JOIN b ON a.id = b.id WHERE b.profile->>'email' IS NOT NULL";
    check([
      [other, live, ["profile"], true],
      [other, null, ["profile"], true],
      [
        "SELECT a.profile FROM a JOIN b ON a.id = b.id WHERE a.profile->>'email' IS NOT NULL",
        live,
        ["profile", "email"],
        true,
      ],
      // Two rows of one table hold documents of one column.
      [
        "SELECT m.profile FROM users m JOIN users e ON e.manager_id = m.id WHERE e.profile->>'email' IS NOT NULL",
        null,
        ["profile", "email"],
        true,
      ],
    ]);
  });

  it("follows the document through an unchanged alias, never through one that rebuilds it", () => {
    check([
      [
        "SELECT x.p FROM (SELECT profile AS p FROM users) x WHERE x.p->>'email' IS NOT NULL",
        null,
        ["p", "profile", "email"],
        true,
      ],
      [
        "WITH c AS (SELECT profile FROM users WHERE profile->>'email' IS NOT NULL) SELECT profile FROM c",
        users,
        ["profile", "email"],
        true,
      ],
      [
        "SELECT profile FROM a UNION ALL SELECT profile FROM b WHERE b.profile->>'email' IS NOT NULL",
        null,
        ["profile", "email"],
        true,
      ],
      [
        "SELECT profile - 'email' AS p FROM users WHERE profile->>'email' IS NOT NULL",
        users,
        ["p", "profile"],
        true,
      ],
      [
        "SELECT v.p FROM users u CROSS JOIN LATERAL (VALUES (u.profile)) v(p) WHERE u.profile->>'email' IS NOT NULL",
        users,
        ["p", "profile", "email", "column1"],
        true,
      ],
      // A part of the document is not the document.
      [
        "SELECT profile->'contact' AS c FROM users WHERE profile->>'ssn' IS NOT NULL",
        users,
        ["c", "profile", "contact"],
        true,
      ],
    ]);
  });

  it("leaves a document a JSON function reads untraced where it is returned, learning no key", () => {
    check([
      [
        "SELECT jsonb_build_object('payload', profile) AS o FROM users WHERE profile->>'email' IS NOT NULL",
        users,
        ["o", "profile", "email"],
        false,
      ],
      [
        "SELECT jsonb_agg(profile) FROM users WHERE profile->>'email' IS NOT NULL",
        users,
        ["jsonb_agg", "profile", "email"],
        false,
      ],
      // Only the document the call read: another returned column stays traced.
      [
        "SELECT id FROM users WHERE jsonb_extract_path_text(profile, 'email') IS NOT NULL",
        users,
        ["id"],
        true,
      ],
    ]);
  });

  it("returns what a write put in a column, read against the row as it was", () => {
    const live = { users: ["id", "profile", "backup"] };
    const removed =
      "UPDATE users SET profile = profile - 'email' WHERE profile->>'email' IS NOT NULL";
    const copied = "UPDATE users SET profile = backup WHERE profile->>'email' IS NOT NULL";
    check([
      [`${removed} RETURNING profile`, live, ["profile"], true],
      [`${removed} RETURNING new.profile`, live, ["profile"], true],
      [`${removed} RETURNING old.profile`, live, ["profile", "email"], true],
      [`${copied} RETURNING backup`, live, ["backup"], true],
      [`${copied} RETURNING profile`, live, ["profile", "backup"], true],
      [
        "INSERT INTO archive (memo) SELECT profile FROM users WHERE profile->>'email' IS NOT NULL ON CONFLICT (id) DO UPDATE SET other = EXCLUDED.memo RETURNING other",
        { archive: ["id", "memo", "other"], users: ["id", "profile"] },
        ["other", "memo", "profile", "email"],
        true,
      ],
    ]);
  });

  it("gives a key whose column cannot be told apart to every candidate", () => {
    check([
      [
        "SELECT a.profile FROM a JOIN b ON a.id = b.id WHERE profile->>'email' IS NOT NULL",
        null,
        ["profile", "email"],
        true,
      ],
    ]);
  });
});

describe("analyzeOutput, round 3 of the cross-review", () => {
  const users = { users: ["id", "profile"] };
  const where = "WHERE profile->>'email' IS NOT NULL";

  it("finds the document a key is read from through what hands it back whole", () => {
    check([
      [
        "SELECT profile FROM users WHERE coalesce(profile, '{}'::jsonb)->>'email' IS NOT NULL",
        users,
        ["profile", "email"],
        true,
      ],
      [
        "SELECT profile FROM users WHERE (CASE WHEN id > 0 THEN profile ELSE '{}'::jsonb END)->>'email' IS NOT NULL",
        users,
        ["profile", "email"],
        true,
      ],
      // Either column may hold the key: both get it.
      [
        "SELECT profile FROM users WHERE coalesce(profile, backup)->>'email' IS NOT NULL",
        { users: ["id", "profile", "backup"] },
        ["profile", "email"],
        true,
      ],
      // A FROM function's declared fields describe its result, not its argument's keys.
      [
        "SELECT u.profile FROM users u, jsonb_to_record(u.profile) AS r(email text)",
        users,
        ["profile"],
        false,
      ],
    ]);
  });

  it("never reads a JSON function's literals, a key or a value alike", () => {
    check([
      [
        `SELECT jsonb_build_array(profile, 'ssn') AS a FROM users ${where}`,
        users,
        ["a", "profile", "email"],
        false,
      ],
      [
        "SELECT jsonb_extract_path(profile, 'contact') AS c FROM users WHERE profile->>'ssn' IS NOT NULL",
        users,
        ["c", "profile", "ssn"],
        false,
      ],
    ]);
  });

  it("gives a key whose document cannot be pinned to every candidate", () => {
    check([
      [
        `SELECT u.id, u.profile FROM users u, generate_series(1, 3) g ${where}`,
        null,
        ["id", "profile", "email"],
        true,
      ],
      [
        "SELECT u.profile FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND profile->>'email' LIKE '%@acme.com')",
        null,
        ["profile", "email"],
        true,
      ],
      [
        "SELECT (SELECT profile FROM orders LIMIT 1) AS p FROM users u WHERE u.profile->>'email' IS NOT NULL",
        null,
        ["p", "profile", "email"],
        true,
      ],
      // Nothing was read from either candidate.
      [
        "SELECT (SELECT name FROM orders o WHERE o.user_id = u.id LIMIT 1) AS n FROM users u",
        null,
        ["n", "name"],
        true,
      ],
    ]);
  });

  it("counts one table column once, and keeps an INSERT's rows away from its target", () => {
    check([
      [
        "DELETE FROM sessions WHERE data->>'user' = '42' RETURNING id, data",
        null,
        ["id", "data", "user"],
        true,
      ],
      [
        "INSERT INTO users (id, profile) SELECT id, profile FROM staging ON CONFLICT (id) DO NOTHING RETURNING profile",
        users,
        ["profile"],
        true,
      ],
    ]);
  });

  it("follows writes alike with and without the target's columns", () => {
    const live = { users: ["id", "profile", "memo"], staging: ["id", "profile"] };
    const upsert = "INSERT INTO users (id, profile) SELECT id, profile FROM staging";
    const rows = ["((SELECT profile FROM users WHERE profile->>'ssn' = '1' LIMIT 1))", "('x')"];
    const both = (sql: string, names: string[]): Case[] => [
      [sql, live, names, true],
      [sql, null, names, true],
    ];
    check([
      ...both(
        `${upsert} ON CONFLICT (id) DO UPDATE SET memo = EXCLUDED.profile->>'ssn' RETURNING profile`,
        ["profile", "ssn"],
      ),
      ...both(
        `${upsert} WHERE staging.profile->>'ssn' IS NOT NULL ON CONFLICT (id) DO UPDATE SET profile = '{}' RETURNING profile`,
        ["profile", "ssn"],
      ),
      // The conflicting row keeps its old profile, read for ssn.
      ...both(
        "INSERT INTO users (id, profile) VALUES (1, '{}') ON CONFLICT (id) DO UPDATE SET memo = 'seen' WHERE users.profile->>'ssn' IS NULL RETURNING profile",
        ["profile", "ssn"],
      ),
      // Replaced on conflict, inserted otherwise: the old profile is never returned.
      ...both(
        "INSERT INTO users (id, profile) VALUES (1, '{}') ON CONFLICT (id) DO UPDATE SET profile = '{}' WHERE users.profile->>'ssn' IS NULL RETURNING profile",
        ["profile"],
      ),
      ...both(`INSERT INTO archive (memo) VALUES ${rows.join(", ")} RETURNING memo`, [
        "memo",
        "profile",
        "ssn",
      ]),
      ...both(
        `INSERT INTO archive (memo) VALUES ${[...rows].reverse().join(", ")} RETURNING memo`,
        ["memo", "profile", "ssn"],
      ),
    ]);
  });

  it("learns the keys a key-test operator names, never the values", () => {
    const sql = (test: string) => `SELECT profile FROM users WHERE ${test}`;
    check([
      [sql("profile ? 'ssn'"), users, ["profile", "ssn"], true],
      [sql("profile ?| array['ssn', 'email']"), users, ["profile", "ssn", "email"], true],
      [sql(`profile @> '{"ssn": "known"}'::jsonb`), users, ["profile", "ssn"], true],
      [sql(`profile @> '{"note": "ssn"}'::jsonb`), users, ["profile", "note"], true],
      [sql(`profile @> '["ssn"]'::jsonb`), users, ["profile"], true],
      ["SELECT profile ? 'ssn' AS has FROM users", users, ["has"], true],
    ]);
  });

  it("follows the document through CAST, CASE, aggregates, windows and scalar subqueries", () => {
    check([
      [
        `SELECT CAST(profile AS text) AS t FROM users ${where}`,
        users,
        ["t", "profile", "email"],
        true,
      ],
      [
        `SELECT CASE WHEN id > 0 THEN profile END AS c FROM users ${where}`,
        users,
        ["c", "profile", "email"],
        true,
      ],
      [
        `SELECT max(profile::text) AS m FROM users ${where}`,
        users,
        ["m", "profile", "email"],
        true,
      ],
      [
        `SELECT lag(profile) OVER (ORDER BY id) AS l FROM users ${where}`,
        users,
        ["l", "profile", "email"],
        true,
      ],
      [
        "SELECT (SELECT u2.profile FROM users u2 WHERE u2.id = u.id) AS s FROM users u WHERE u.profile->>'email' IS NOT NULL",
        users,
        ["s", "profile", "email"],
        true,
      ],
    ]);
  });

  it("resolves a deep chain of derived tables once", () => {
    let sql = "SELECT email AS x FROM people";
    for (let i = 0; i < 20; i++) sql = `SELECT x FROM (${sql}) t${i}`;
    const start = performance.now();
    check([[sql, null, ["x", "email"], true]]);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("analyzeOutput, round 4 of the cross-review", () => {
  const users = { users: ["id", "profile"] };

  // A key a column supplies may be any key: the ones read elsewhere are kept.
  it("leaves a value read through a key nobody spelled out untraced", () => {
    check([
      [
        "SELECT profile->>k.name AS v FROM users, keys k WHERE profile->>'ssn' IS NOT NULL",
        { ...users, keys: ["name"] },
        ["v", "profile", "ssn"],
        false,
      ],
    ]);
  });
  it("learns keys read through what a FROM function unpacks, or past an opaque neighbour", () => {
    check([
      [
        "SELECT u.id, u.profile FROM users u, jsonb_to_recordset(u.profile->'contacts') AS c(email text) WHERE c.email LIKE '%@acme.com'",
        null,
        ["id", "profile", "contacts"],
        false,
      ],
      [
        "SELECT u.id, u.profile FROM users u, jsonb_array_elements(u.profile->'contacts') c WHERE c->>'email' LIKE '%@acme.com'",
        null,
        ["id", "profile", "contacts", "email"],
        false,
      ],
      [
        "SELECT u.profile FROM users u, generate_series(1, 3) g WHERE EXISTS (SELECT 1 FROM unnest(ARRAY[1]) p WHERE profile->>'ssn' IS NOT NULL)",
        null,
        ["profile", "ssn"],
        true,
      ],
    ]);
  });

  // Untraced by the outer column `p` may read (R2-5), never by the nesting itself.
  it("keeps a key read two correlations away", () => {
    check([
      [
        "WITH d AS (SELECT (SELECT profile FROM orders LIMIT 1) AS profile FROM users) SELECT (SELECT profile FROM items LIMIT 1) AS p FROM d WHERE d.profile->>'ssn' IS NOT NULL",
        null,
        ["p", "profile", "ssn"],
        false,
      ],
    ]);
  });
});

describe("analyzeOutput on PostgreSQL's own grammar", () => {
  it("reads the clauses node-sql-parser could not", () => {
    check([
      ["SELECT email FROM people FETCH FIRST 1 ROW ONLY", null, ["email"], true],
      ["SELECT text 'known@example.invalid' AS memo", null, ["memo"], true],
      [
        "SELECT * FROM people TABLESAMPLE SYSTEM (1)",
        { people: ["id", "email"] },
        ["id", "email"],
        true,
      ],
      // NULLIF returns its first argument; the second is only compared.
      ["SELECT NULLIF(email, phone) AS v FROM people", null, ["v", "email"], true],
    ]);
  });

  it("names RETURNING's rows before and after the write as the statement does", () => {
    const people = { people: ["id", "memo", "email"] };
    check([
      [
        "UPDATE people SET memo = email RETURNING old.*, new.*",
        people,
        ["id", "memo", "email"],
        true,
      ],
      [
        "UPDATE people SET memo = email RETURNING WITH (OLD AS before, NEW AS after) before.memo, after.memo",
        people,
        ["memo", "email"],
        true,
      ],
      [
        "UPDATE people SET memo = email RETURNING WITH (OLD AS before) old.memo",
        people,
        ["memo"],
        false,
      ],
    ]);
  });

  it("hands each column of a multiple assignment its own source column", () => {
    check([
      [
        "UPDATE people SET (memo, other) = (SELECT email, phone FROM contacts LIMIT 1) RETURNING memo",
        null,
        ["memo", "email"],
        true,
      ],
      [
        "UPDATE people SET (memo, other) = (email, phone) RETURNING other",
        null,
        ["other", "phone"],
        true,
      ],
    ]);
  });

  // SECURITY: writing one key of a document leaves the others in it, ssn included.
  it("keeps what a partial write leaves in the column", () => {
    const sql =
      "UPDATE people SET profile['note'] = 'x' WHERE profile->>'ssn' IS NOT NULL RETURNING profile";
    check([
      [sql, null, ["profile", "ssn"], true],
      [sql, { people: ["id", "profile"] }, ["profile", "ssn"], true],
      [
        "UPDATE people SET profile = '{}' WHERE profile->>'ssn' IS NOT NULL RETURNING profile",
        { people: ["id", "profile"] },
        ["profile"],
        true,
      ],
    ]);
  });

  // SECURITY: a modifying CTE returns nothing to the query, but what it reads out of a document the
  // query returns still describes that document.
  it("keeps what a modifying CTE reads, with or without RETURNING", () => {
    const tail = "SELECT profile FROM users";
    const both = (sql: string): Case[] => [
      [sql, null, ["profile", "ssn"], true],
      [sql, { users: ["id", "memo", "profile"] }, ["profile", "ssn"], true],
    ];
    check([
      ...both(`WITH changed AS (UPDATE users SET memo = profile->>'ssn') ${tail}`),
      ...both(`WITH changed AS (UPDATE users SET memo = profile->>'ssn' RETURNING id) ${tail}`),
      ...both(`WITH changed AS (DELETE FROM users WHERE profile->>'ssn' IS NOT NULL) ${tail}`),
      ...both(
        `WITH changed AS (INSERT INTO contacts (email) SELECT profile->>'ssn' FROM users) ${tail}`,
      ),
    ]);
  });

  // SECURITY: a row MERGE deletes, or matches without an action, returns what it held.
  it("returns what any of MERGE's actions, or none, left in a column", () => {
    check([
      [
        "MERGE INTO people p USING contacts c ON p.id = c.id WHEN MATCHED THEN UPDATE SET memo = c.email RETURNING p.memo",
        null,
        ["memo", "email"],
        true,
      ],
      [
        "MERGE INTO people p USING contacts c ON p.id = c.id WHEN MATCHED THEN UPDATE SET memo = c.email WHEN NOT MATCHED THEN INSERT (id, memo) VALUES (c.id, c.phone) RETURNING new.memo",
        null,
        ["memo", "email", "phone"],
        true,
      ],
      [
        "MERGE INTO people p USING contacts c ON p.id = c.id AND p.profile->>'ssn' IS NOT NULL WHEN MATCHED AND c.gone THEN DELETE WHEN MATCHED THEN UPDATE SET profile = '{}' RETURNING p.profile",
        { people: ["id", "profile"] },
        ["profile", "ssn"],
        true,
      ],
    ]);
  });

  it("leaves SQL/JSON untraced unless it only tests", () => {
    check([
      ["SELECT JSON_VALUE(profile, '$.email') AS e FROM people", null, ["e", "profile"], false],
      ["SELECT JSON_QUERY(profile, '$.contact') AS c FROM people", null, ["c", "profile"], false],
      [
        "SELECT JSON_OBJECT('contact': email) AS payload FROM people",
        null,
        ["payload", "email"],
        false,
      ],
      ["SELECT JSON_ARRAY(email) AS payload FROM people", null, ["payload", "email"], false],
      ["SELECT JSON_ARRAY(SELECT email FROM people) AS payload", null, ["payload", "email"], false],
      [
        "SELECT j.email FROM people p, JSON_TABLE(p.profile, '$' COLUMNS (email text PATH '$.email')) AS j",
        null,
        ["email", "profile"],
        false,
      ],
      [
        "SELECT JSON_EXISTS(profile, '$.email') AS has_email FROM people",
        null,
        ["has_email"],
        true,
      ],
      ["SELECT email IS JSON AS ok FROM people", null, ["ok"], true],
      // Read by a path, the document it returns is untraced.
      ["SELECT profile FROM people WHERE JSON_EXISTS(profile, '$.ssn')", null, ["profile"], false],
    ]);
  });

  it("follows a function in FROM only to its arguments, ordinality or not", () => {
    check([
      [
        "SELECT f.x FROM people p, ROWS FROM (unnest(ARRAY[p.email])) WITH ORDINALITY AS f(x, n)",
        null,
        ["x", "email"],
        false,
      ],
    ]);
  });

  it("resolves joins as PostgreSQL scopes them", () => {
    const live = { a: ["id", "code"], b: ["id", "email"] };
    check([
      // An aliased join hides its tables.
      ["SELECT a.code FROM (a JOIN b USING (id)) AS j", live, ["code"], false],
      ["SELECT j.email FROM (a JOIN b USING (id)) AS j", live, ["email"], true],
      // A USING alias names the merged key and leaves both tables in reach.
      ["SELECT x.id, b.email FROM a JOIN b USING (id) AS x", live, ["id", "email"], true],
      // Which names NATURAL merges takes both sides' columns.
      ["SELECT * FROM a NATURAL JOIN b", null, [], false],
    ]);
  });

  // SECURITY: where names compare without case, "X" and "x" may be two CTEs or one.
  it("never lets a CTE named alike hide another one's columns", () => {
    const sql =
      'WITH "X" AS (SELECT email AS v FROM people), "x" AS (SELECT id AS v FROM people) SELECT v FROM "X"';
    check([[sql, null, ["v", "email"], true]]);
  });

  // SECURITY: a name no known column answers to means the walker misread something, an implicit
  // label for one, so the value it stands for is untraced rather than empty.
  it("leaves a name no known column has untraced", () => {
    check([
      [
        "SELECT s.memo FROM (SELECT email FROM people UNION SELECT phone AS memo FROM contacts) s",
        null,
        ["memo"],
        false,
      ],
      [
        "SELECT s.coalesce FROM (SELECT coalesce(email, '') FROM people) s",
        null,
        ["coalesce", "email"],
        true,
      ],
      ["SELECT s.text FROM (SELECT 'x'::text) s", null, ["text"], true],
    ]);
  });
});

describe("textSchema, the column behind a flagged name", () => {
  const live: Record<string, string[]> = {
    staff: ["id", "team_id", "left_at", "status", "profile"],
    teams: ["id", "status", "company_left"],
    contacts: ["id", "team_id", "company_left", "company_name"],
    "a.firms": ["id", "company_name"],
    "b.firms": ["id", "company_name"],
  };
  const read = (sql: string, columns: Live = live) => {
    const schema = textSchema(sql, "postgresql", lookup(columns));
    const sources = schema?.sources?.map((s) =>
      [s.schema, s.table, s.column].filter((part) => part !== null).join("."),
    );
    return { flagged: [...(schema?.pii ?? []), ...(schema?.client ?? [])], sources };
  };
  const cases = (list: [sql: string, sources: string[], columns?: Live][]) => {
    for (const [sql, sources, columns] of list) {
      const { flagged, sources: found } = read(sql, columns);
      expect(flagged, sql).not.toEqual([]);
      expect(found, sql).toEqual(sources);
    }
  };

  it("gives the column that has the name, wherever the read returns it from", () => {
    cases([
      ["SELECT id, company_left FROM contacts WHERE team_id = 4", ["contacts.company_left"]],
      ["SELECT * FROM contacts", ["contacts.company_left", "contacts.company_name"]],
      ["SELECT company_left AS x FROM contacts", ["contacts.company_left"]],
      ["SELECT upper(company_name) FROM contacts", ["contacts.company_name"]],
      ["SELECT max(company_name) AS company_name FROM contacts", ["contacts.company_name"]],
      [
        "WITH c AS (SELECT * FROM contacts) SELECT x.company_name FROM c x",
        ["contacts.company_name"],
      ],
      ["SELECT company_left FROM contacts JOIN teams USING (company_left)", []],
      ["SELECT c.company_name FROM a.firms c", ["a.firms.company_name"]],
    ]);
  });

  it("flags a column by its own name, never by an alias that only renames it", () => {
    for (const sql of [
      "SELECT s.id, s.left_at AS company_left FROM staff s WHERE s.team_id = 4",
      "SELECT x.company_left FROM (SELECT left_at AS company_left FROM staff) x",
      "WITH x(company_left) AS (SELECT left_at FROM staff) SELECT * FROM x",
      "SELECT left_at AS company_left FROM staff UNION SELECT left_at FROM staff WHERE id > 1",
      "SELECT left_at AS company_left, status AS company_left FROM staff",
    ])
      expect(read(sql), sql).toEqual({ flagged: [], sources: [] });
    cases([
      ["SELECT company_left AS status FROM teams", ["teams.company_left"]],
      ["SELECT x.s FROM (SELECT company_left AS s FROM teams) x", ["teams.company_left"]],
      [
        "SELECT t.company_left AS x, s.left_at AS company_left FROM teams t, staff s",
        ["teams.company_left"],
      ],
    ]);
  });

  it("keeps every other alert: only the alias of one whole column goes", () => {
    const kept = (sql: string, names: string[]) =>
      expect(new Set(read(sql).flagged), sql).toEqual(new Set(names));
    // A write returns what was put in the column.
    kept("UPDATE staff SET status = t.company_left FROM teams t RETURNING staff.status", [
      "company_left",
    ]);
    kept("INSERT INTO staff (status) SELECT company_name FROM contacts RETURNING status", [
      "company_name",
    ]);
    kept("UPDATE staff SET status = upper(status) RETURNING status AS company_left", [
      "company_left",
    ]);
    kept(
      "WITH w AS (UPDATE staff SET status = 'x' RETURNING status AS company_left) SELECT * FROM w",
      ["company_left"],
    );
    // A recursive step may carry any of its values in any of its columns.
    kept("WITH RECURSIVE r AS (SELECT id, company_name FROM contacts) SELECT id FROM r", [
      "company_name",
    ]);
    kept("WITH RECURSIVE r AS (SELECT id, profile->>'email' AS x FROM staff) SELECT id FROM r", [
      "email",
    ]);
    // Another result nobody could trace may have that very name.
    kept("SELECT (profile).*, left_at AS company_left FROM staff", ["company_left"]);
    kept("SELECT h.*, s.status AS phone FROM hidden h, staff s", ["phone"]);
    kept(
      "SELECT x.* FROM a.firms, LATERAL (SELECT a.firms.*, s.status AS phone FROM (SELECT 1 AS n) firms, staff s) x",
      ["phone"],
    );
    // The keys read out of a document tell what it holds, under any alias.
    kept("SELECT profile AS company_left FROM staff WHERE profile->>'email' IS NOT NULL", [
      "email",
    ]);
  });

  it("keeps the flag of a name that is more than an alias, with no column to change", () => {
    cases([
      // Converted, calculated, a part of a document, or one of several.
      ["SELECT left_at::date AS company_left FROM staff", []],
      ["SELECT x.l AS company_left FROM (SELECT left_at::date AS l FROM staff) x", []],
      ["SELECT left_at AS company_left FROM staff UNION SELECT left_at::date FROM staff", []],
      ["SELECT left_at IS NOT NULL AS company_left FROM staff", []],
      ["SELECT date(left_at) AS company_left FROM staff", []],
      ["SELECT coalesce(left_at, now()) AS company_left FROM staff", []],
      ["SELECT CASE WHEN id > 1 THEN left_at END AS company_left FROM staff", []],
      ["SELECT (SELECT left_at FROM staff LIMIT 1) AS company_left", []],
      ["SELECT count(*) AS company_left FROM staff", []],
      ["SELECT profile->>'left' AS company_left FROM staff", []],
      ["SELECT profile->>'company_left' FROM staff", []],
      ["SELECT left_at AS company_left FROM staff UNION SELECT status FROM teams", []],
      ["SELECT left_at AS company_left FROM staff UNION ALL SELECT * FROM hidden", []],
      ["SELECT left_at AS company_left, count(*) AS company_left FROM staff GROUP BY 1", []],
      // Nothing proves which column it is.
      ["SELECT left_at AS company_left FROM hidden", []],
      ["SELECT id AS company_left FROM staff JOIN teams USING (id)", []],
      [
        "SELECT x.company_left FROM (SELECT (s.profile).*, s.left_at FROM staff s) x(a, company_left)",
        [],
      ],
      [
        "SELECT x.company_left FROM (SELECT (s.profile).*, s.* FROM staff s) x(a, company_left)",
        [],
      ],
      [
        "WITH RECURSIVE r AS (SELECT left_at AS company_left FROM staff UNION SELECT * FROM r) SELECT * FROM r",
        [],
      ],
      [
        "WITH t AS (SELECT id FROM a.firms) SELECT x.company_left FROM a.firms, LATERAL (SELECT a.firms.*, s.id, s.left_at FROM t firms, staff s) x(p, q, company_left)",
        [],
      ],
    ]);
  });

  it("never gives a column that only shares the name", () => {
    cases([
      [
        "SELECT s.status, count(*) AS company_left FROM staff s JOIN teams t ON t.company_left = s.status GROUP BY s.status",
        [],
      ],
      [
        "SELECT c.company_left FROM contacts c JOIN teams t ON t.company_left = c.company_left",
        ["contacts.company_left"],
      ],
      [
        "WITH contacts AS (SELECT count(*) AS company_left FROM staff) SELECT company_left FROM contacts",
        [],
      ],
      ["SELECT a.firms.company_name FROM a.firms, b.firms", []],
      ["SELECT a.firms.company_name FROM a.firms", ["a.firms.company_name"]],
      ["SELECT a.firms.* FROM a.firms", ["a.firms.company_name"]],
      ["SELECT a.firms.* FROM a.firms, b.firms", []],
      [
        "SELECT (SELECT a.firms.company_name FROM b.firms WHERE b.firms.company_name <> '' LIMIT 1) FROM a.firms",
        [],
      ],
    ]);
  });

  it("never takes a column the result might not hold", () => {
    cases([
      // Part of a row, or of a value built from several.
      ["SELECT (c).id AS company_name FROM contacts c", []],
      ["SELECT to_jsonb(c) ->> 'id' AS company_name FROM contacts c", []],
      ["SELECT to_jsonb(c) - 'company_name' AS company_name FROM contacts c", []],
      ["SELECT (x).id AS company_name FROM (SELECT 1 AS id, company_name FROM contacts) x", []],
      [
        "SELECT to_jsonb(q) ->> 'n' AS company_name FROM (SELECT count(*) AS n, c.company_name FROM contacts c GROUP BY 2) q",
        [],
      ],
      [
        "SELECT jsonb_build_object('id', 1, 'n', company_name) ->> 'id' AS company_name FROM contacts",
        [],
      ],
      ["SELECT jsonb_extract_path_text(to_jsonb(c), 'id') AS company_name FROM contacts c", []],
      [
        "SELECT 'x' AS company_name UNION ALL SELECT jsonb_extract_path_text(to_jsonb(c), 'id') FROM contacts c",
        [],
      ],
      [
        "SELECT x.company_name FROM contacts c, jsonb_to_record(to_jsonb(c)) AS x(company_name text)",
        [],
      ],
      // Positions after a list of fields nobody can count.
      ["SELECT x.a FROM (SELECT (c).* FROM contacts c) x(a, b)", []],
      // Functions may return more columns than their alias names, and NATURAL puts shared ones first.
      [
        "SELECT x.company_total FROM (SELECT * FROM unnest(ARRAY[1]) WITH ORDINALITY u(a), staff s) x(p, q, company_total)",
        [],
      ],
      [
        "SELECT j.company_total FROM (jsonb_each('{}') u(k) CROSS JOIN staff s) AS j(p, q, company_total)",
        [],
      ],
      [
        "SELECT x.company_total FROM (SELECT * FROM staff NATURAL JOIN hidden) x(company_total)",
        [],
      ],
      [
        "SELECT x.company_left FROM (SELECT a.firms.*, s.id, s.left_at FROM a.firms, b.firms, staff s) x(a, b, company_left)",
        [],
      ],
      ["SELECT split_part(c::text, ',', 1) AS company_name FROM contacts c", []],
      ["SELECT (array_append(ARRAY['fixed'], company_name))[1] AS company_name FROM contacts", []],
      [
        "SELECT x.company_total FROM (SELECT v.*, t.* FROM contacts c, LATERAL (VALUES (c.*, 1)) v, teams t) x(p, q, r, company_total)",
        [],
      ],
      [
        "WITH firms AS (SELECT company_name, id FROM a.firms) SELECT x.company_total FROM a.firms, LATERAL (SELECT a.firms.* FROM firms LIMIT 1) x(p, company_total)",
        [],
      ],
      [
        "WITH firms AS (SELECT id AS company_name FROM a.firms) SELECT x.company_name FROM a.firms, LATERAL (SELECT a.firms.* FROM firms LIMIT 1) x",
        [],
      ],
      [
        "SELECT x.company_name FROM a.firms, LATERAL (SELECT a.firms.company_name FROM a.contacts firms LIMIT 1) x",
        [],
        { "a.firms": ["id", "company_name"], "a.contacts": ["id", "company_name"] },
      ],
      [
        "WITH firms AS (SELECT 1 AS one) SELECT x.company_total FROM a.firms, LATERAL (SELECT a.firms.*, s.* FROM firms, staff s) x(p, q, company_total)",
        [],
      ],
      [
        "WITH firms AS (SELECT 1 AS one) SELECT y.company_total FROM a.firms, LATERAL (SELECT * FROM (SELECT a.firms.* FROM firms) x(p), staff s) y(p, q, company_total)",
        [],
      ],
      [
        "SELECT x.company_total FROM (SELECT b.firms.*, s.* FROM a.firms, b.firms, staff s) x(p, q, r, u, v, company_total)",
        [],
      ],
      [
        "WITH f AS (SELECT 1 AS one), g AS (SELECT 1 AS one, 2 AS two) SELECT q.company_left FROM a.f, a.g, LATERAL (SELECT id, left_at AS company_left, id AS i, id AS j FROM staff UNION ALL SELECT a.f.*, s.left_at, a.g.* FROM f, g, staff s) q",
        [],
        { staff: ["id", "left_at"], "a.f": ["id", "status"], "a.g": ["id"] },
      ],
      [
        "SELECT * FROM (VALUES (1, 'v')) q(id, company_left) LEFT JOIN (SELECT b.firms.*, t.company_left AS s FROM a.firms, b.firms, teams t) r(a, b, c, company_left) USING (company_left)",
        [],
      ],
      // The fields of a composite column do not answer to the name of the column.
      [
        "SELECT (SELECT company_left FROM (SELECT (t.company_left).* FROM teams t) q LIMIT 1) FROM (SELECT company_left FROM contacts) o",
        [],
      ],
      // What a function was given, or what was removed, is not always in the result.
      ["SELECT (s.profile).left_on AS company_left FROM staff s", []],
      ["SELECT (pair(c.company_name, c.team_id))[2] AS company_name FROM contacts c", []],
      ["SELECT (pair(c.company_name, to_jsonb(c)))[2] AS company_name FROM contacts c", []],
      [
        "SELECT jsonb_extract_path_text(jsonb_build_object('id', c.id, 'n', c.company_name), 'id') AS company_name FROM contacts c",
        [],
      ],
      [
        "SELECT jsonb_build_object('id', c.id, 'n', c.company_name) - 'n' AS company_name FROM contacts c",
        [],
      ],
      // A merged key: the kind of join tells which side it returns.
      ["SELECT company_name FROM contacts LEFT JOIN a.firms USING (company_name)", []],
      ["SELECT company_name FROM hidden LEFT JOIN contacts USING (company_name)", []],
      ["SELECT * FROM a.firms RIGHT JOIN b.firms USING (id, company_name)", []],
      ["SELECT company_name FROM a.firms NATURAL LEFT JOIN b.firms", []],
      ["SELECT * FROM a.firms NATURAL RIGHT JOIN hidden", []],
      [
        "SELECT company_name FROM (SELECT (s.profile).* FROM staff s) q NATURAL LEFT JOIN contacts",
        [],
      ],
      // A row is not one of its columns, even where its name is also an outer column.
      ["SELECT id(c) AS company_name FROM contacts c", []],
      ["SELECT v.company_name FROM contacts c, LATERAL (VALUES (c.*)) v(company_name)", []],
      [
        "SELECT (SELECT status FROM contacts status WHERE status.company_name <> '' LIMIT 1) AS company_name FROM staff",
        [],
      ],
      // A field nobody listed can have the name, and hide an outer column.
      [
        "SELECT (SELECT company_name FROM (SELECT (s.profile).* FROM staff s) q LIMIT 1) FROM contacts",
        [],
      ],
      [
        "SELECT x.company_name FROM (SELECT (s.profile).*, c.company_name AS z FROM staff s, contacts c) x(a, company_name)",
        [],
      ],
      [
        "SELECT x.company_left FROM (SELECT (s.profile).*, s.* FROM staff s) x(a, company_left)",
        [],
      ],
      // A step of WITH RECURSIVE that feeds on itself, or that reads one written after it.
      [
        "WITH RECURSIVE a AS (SELECT * FROM contacts, a.firms f), contacts AS (SELECT 1 AS one) SELECT x.company_total FROM a x(p, q, r, s, company_total)",
        [],
      ],
      [
        "WITH RECURSIVE a(p, q, r, s, company_total) AS (SELECT * FROM contacts, a.firms f), contacts AS (SELECT 1 AS one) SELECT company_total FROM a",
        [],
      ],
      [
        "WITH RECURSIVE r AS (SELECT id, company_name FROM contacts UNION ALL SELECT id + 1, 'x' FROM r) SELECT id AS company_name FROM r",
        [],
      ],
      [
        "WITH RECURSIVE a AS (SELECT company_name FROM contacts), contacts AS (SELECT status AS company_name FROM staff) SELECT company_name FROM a",
        [],
      ],
      [
        "WITH firms AS (SELECT left_at FROM staff), x AS (WITH RECURSIVE a AS (SELECT left_at AS company_left FROM firms), firms AS (SELECT id AS left_at FROM teams) SELECT * FROM a) SELECT * FROM x",
        [],
      ],
      // A step that has the name of the table written with its schema.
      [
        "WITH firms AS (SELECT id AS company_name FROM a.firms) SELECT x.company_name FROM a.firms, LATERAL (SELECT a.firms.company_name FROM firms LIMIT 1) x",
        [],
      ],
    ]);
  });

  it("keeps the column through every step sure to return it", () => {
    const name = ["contacts.company_name"];
    cases([
      ["SELECT company_name::jsonb->'a'->>'b' AS x FROM contacts", name],
      ["SELECT jsonb_build_object('n', company_name) AS payload FROM contacts", name],
      ["SELECT (array_agg(company_name ORDER BY id DESC))[1] AS x FROM contacts", name],
      ["SELECT split_part(company_name, ' ', 2) AS x FROM contacts", name],
      ["SELECT json_agg(company_name) AS company_name FROM contacts", name],
      ["SELECT CASE WHEN id > 1 THEN company_name END AS x FROM contacts", name],
      ["SELECT c.company_name FROM contacts c LEFT JOIN a.firms USING (company_name)", name],
      ["SELECT company_name FROM contacts JOIN teams USING (id)", name],
      ["SELECT 'n' || lower(trim(company_name)) AS x FROM contacts", name],
      ["SELECT (SELECT company_name FROM contacts LIMIT 1) AS x", name],
      ["SELECT first_value(company_name) OVER (ORDER BY id) AS x FROM contacts", name],
      [
        "SELECT coalesce(c.company_name, f.company_name) AS company_name FROM contacts c, a.firms f",
        ["contacts.company_name", "a.firms.company_name"],
      ],
      [
        "SELECT company_name FROM contacts UNION SELECT company_name FROM a.firms",
        ["contacts.company_name", "a.firms.company_name"],
      ],
      ["SELECT x.n FROM (SELECT * FROM contacts) x(a, b, c, n)", name],
      [
        "WITH a AS (SELECT company_name FROM contacts), contacts AS (SELECT status AS company_name FROM staff) SELECT company_name FROM a",
        name,
      ],
      [
        "WITH RECURSIVE r AS (SELECT id, company_name FROM contacts UNION ALL SELECT c.id, c.company_name FROM contacts c JOIN r ON r.id = c.team_id) SELECT company_name FROM r",
        name,
      ],
    ]);
  });

  // An unqualified name could be either table: only the connection's search path tells.
  it("gives nothing for a table written both with and without its schema", () => {
    const both = { ...live, firms: ["id", "company_name"] };
    cases([
      ["SELECT f.company_name FROM firms f JOIN b.firms g ON g.id = f.id", [], both],
      [
        "SELECT g.company_name FROM firms f JOIN b.firms g ON g.id = f.id",
        ["b.firms.company_name"],
        both,
      ],
    ]);
  });

  it("leaves the names, their order and their count as they were", () => {
    const sql =
      "SELECT s.left_at AS company_left, c.*, upper(c.company_name) FROM staff s, contacts c";
    expect(analyzeOutput(sql, "postgresql", lookup(live))?.names).toEqual([
      "left_at",
      "company_left",
      "id",
      "team_id",
      "company_name",
      "upper",
    ]);
  });
});

// SECURITY: the agent writes the JSON keys, and one may hold any character once decoded. It never
// stands for a table's column, and it reads as written.
describe("textSchema, a JSON key made to look like a column", () => {
  const live = lookup({ staff: ["id", "profile"], contacts: ["id", "company_left"] });
  const forged = String.raw`{"\u0000contacts\u0000company_left": 1}`;
  const hiding = String.raw`{"company_name\u0000x": 1}`;
  const from = "FROM staff s JOIN contacts c ON c.company_left = s.id";

  it("gives no column, whatever reads the key", () => {
    for (const sql of [
      `SELECT xmlforest(s.profile @> '${forged}' AS x) ${from}`,
      `SELECT s.profile ${from} WHERE s.profile @> '${forged}'`,
      `SELECT x.v ${from} JOIN LATERAL (SELECT xmlforest(s.profile @> '${forged}' AS x) AS v) x ON true`,
    ]) {
      const schema = textSchema(sql, "postgresql", live);
      expect(schema?.client, sql).toEqual(["\0contacts\0company_left"]);
      expect(schema?.sources, sql).toEqual([]);
    }
  });

  it("keeps the flag on the whole key", () => {
    const sql = `SELECT xmlforest(s.profile @> '${hiding}' AS x) FROM staff s`;
    expect(textSchema(sql, "postgresql", live)?.client).toEqual(["company_name\0x"]);
  });
});
