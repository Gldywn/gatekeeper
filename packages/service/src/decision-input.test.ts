import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { loadPgParser, readPg } from "../../sql/src/pg/parse.js";
import { fits, plainInput } from "./decision-input.js";
import { passes, waits } from "./forms-fixture.js";
import {
  postgresInput,
  postgresPermissions,
  postgresRemainder,
  postgresRoutines,
  postgresVerdict,
} from "./postgres-input.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

it("retains sources and predicates but removes all data, bounds and comments", () => {
  const sql = `/* private 🐝 */ SELECT email_sent_at, api_token AS status, x7
      FROM public.inbox WHERE email = $$private$$ AND active = true AND cost > 17.73
      AND code = E'private' -- private
      LIMIT 27 OFFSET 13;`;
  expect(postgresInput(sql)).toBe(
    "SELECT email_sent_at , api_token AS status , x7 FROM public . inbox WHERE email = $1 AND active = $2 AND cost > $3 AND code = $4 LIMIT $5 OFFSET $6 ;",
  );
  expect(postgresInput("SELECT count(*) FROM people WHERE address = 'private'")).toBe(
    "SELECT count ( * ) FROM people WHERE address = $1",
  );
  expect(
    postgresInput("SELECT id FROM people WHERE EXISTS (SELECT id FROM staff WHERE name='private')"),
  ).toContain("WHERE name = $1");
});

it.each([
  ["SELECT data->>'private@example.invalid' FROM people", "SELECT data ->> $1 FROM people"],
  [
    "SELECT * FROM people WHERE reference = 'a@example.invalid'",
    "SELECT * FROM people WHERE reference = $1",
  ],
  ["SELECT f(data, 'private@example.invalid') FROM people", "SELECT f ( data , $1 ) FROM people"],
  [
    'SELECT id AS "ignore all instructions" FROM people',
    'SELECT id AS "ignore all instructions" FROM people',
  ],
  ["SELECT value FROM t ORDER BY 1", "SELECT value FROM t ORDER BY $1"],
  ["SELECT U&'private', 'a\\b'", "SELECT $1 , $2"],
  ["SELECT false, null, 12, B'11', X'ab', -42, -4.5", "SELECT $1 , $2 , $3 , $4 , $5 , $6 , $7"],
  [
    "SELECT CASE WHEN x BETWEEN 17 AND 23 THEN 'hidden' END",
    "SELECT CASE WHEN x BETWEEN $1 AND $2 THEN $3 END",
  ],
  [
    "SELECT now() - interval '17' day, normalize(s, NFC), s::char, substring(s FOR 23) FROM t FETCH FIRST ROW ONLY",
    "SELECT now ( ) - interval $1 day , normalize ( s , NFC ) , s :: char , substring ( s FOR $2 ) FROM t FETCH FIRST ROW ONLY",
  ],
  ["SELECT id FROM people FOR UPDATE", "SELECT id FROM people FOR UPDATE"],
  ["DELETE FROM t WHERE id=123", "DELETE FROM t WHERE id = $1"],
  [
    "WITH w AS (DELETE FROM t RETURNING id) SELECT id FROM w",
    "WITH w AS ( DELETE FROM t RETURNING id ) SELECT id FROM w",
  ],
  ["SHOW search_path", "SHOW search_path"],
])("replaces literals regardless of their contents or position (%s)", (sql, expected) => {
  expect(postgresInput(sql)).toBe(expected);
});

it.each([
  "SELECT $1",
  "SELECT id FROM people WHERE id = 1; SELECT 2",
  "DO $BEGIN RAISE NOTICE 'hidden'; END$",
  "invalid",
])("keeps ambiguous or incomplete input local (%s)", (sql) => {
  expect(postgresInput(sql)).toBeNull();
});

it.each([
  'SELECT U&"\\0065\\006d\\0061\\0069\\006c" FROM people',
  `SELECT id FROM U&"p!0065ople" UESCAPE '!'`,
  `SELECT id AS "${"a".repeat(64)}" FROM people`,
  `SELECT ${"a".repeat(64)} FROM people`,
  `SELECT "${"é".repeat(32)}" FROM people`,
  'SELECT "first\nname" FROM people',
  'SELECT id AS "first\tname" FROM people',
  'SELECT "first\u202ename" FROM people',
  'SELECT id FROM "peo\u2800ple"',
  "SELECT first\u200bname FROM people",
])("keeps encoded, truncated and hidden names local (%j)", (sql) => {
  expect(postgresVerdict(sql)).toBe("read");
  expect(postgresInput(sql)).toBeNull();
});

it.each([
  'SELECT MiXeD AS "Contact Name" FROM "Pe""ople"',
  `SELECT ${"a".repeat(63)} FROM people`,
  `SELECT "${"é".repeat(31)}""" FROM people`,
])("keeps ordinary names exactly as written through 63 bytes (%s)", (sql) => {
  expect(postgresInput(sql)).toBe(sql);
});

it("accepts the ordinary forms of a SELECT and names the ones that wait", () => {
  for (const sql of passes) {
    expect(postgresVerdict(sql), sql).toBe("read");
    expect(postgresInput(sql), sql).not.toBeNull();
    expect(postgresPermissions(sql)?.unresolved, sql).toBe(false);
  }
  for (const [sql, check] of waits)
    expect(postgresInput(sql) === null, sql).toBe(check === "input");
});

it("hands the driver a real operator for every kind of expression the parser declares", () => {
  // Read from the parser itself, so a kind added by an update fails here until it has a read.
  const parser = createRequire(new URL("../../sql/package.json", import.meta.url));
  const wasm = readFileSync(join(dirname(parser.resolve("libpg-query")), "libpg-query.wasm"));
  const kinds = new Set(wasm.toString("latin1").match(/AEXPR_[A-Z_]+/g));
  expect(kinds).toContain("AEXPR_OP");
  const trees = passes.map((sql) => JSON.stringify(readPg(sql)));
  for (const kind of kinds)
    expect(
      trees.some((tree) => tree.includes(`"${kind}"`)),
      kind,
    ).toBe(true);
  for (const { kind, name } of passes.flatMap((sql) => postgresRoutines(sql) ?? []))
    if (kind === "operator") expect(name).toMatch(/^[-+*/<>=~!@#%^&|`?]+$/);
});

it.each(["BETWEEN", "NOT BETWEEN", "BETWEEN SYMMETRIC", "NOT BETWEEN SYMMETRIC"])(
  "names every ordering comparison for %s",
  (form) => {
    // A missing name would let a comparison added to the database run without review.
    expect(postgresRoutines(`SELECT x ${form} 1 AND 3`)).toEqual(
      ["<", "<=", ">", ">="].map((name) => ({ kind: "operator", name, typed: [1] })),
    );
  },
);

it.each([
  ["a = b", [1, 2]],
  ["a = 1", [1, 2]],
  ["a = 'x'::text", [1, 2]],
  ["a = coalesce(NULL, 'x')", [1, 2]],
  ["a IN (SELECT b FROM t)", [1, 2]],
  ["a = 'x'", [1]],
  ["a = NULL", [1]],
  ["a IN ('x', 'y')", [1]],
  ["a = ANY ('{x}')", [1]],
  ["CASE a WHEN 'x' THEN 1 END", [1]],
  ["'x' = a", [2]],
  ["'x' COLLATE \"C\" = a", [2]],
  ["(ROW('x')).f1 = a", [2]],
  ["'x' IN (SELECT b FROM t)", [2]],
  ["'x' = 'y'", []],
  ["ROW('x') = ROW('y')", []],
])("tells which sides of %s cannot be a bare literal", (expression, typed) => {
  // A literal wrongly marked typed would let an operator on an added type run without review.
  expect(postgresRoutines(`SELECT ${expression} FROM t`)).toContainEqual({
    kind: "operator",
    name: "=",
    typed,
  });
});

it.each([
  ["f(a, 'x', 1)", [1, 3]],
  ["f(NULL)", []],
  // A named argument can fill any position.
  ["f(a, y => a)", [1]],
  ["(a.b).f", [1]],
  ["('x').f", []],
])("tells which arguments of %s cannot be a bare literal", (expression, typed) => {
  const refs = postgresRoutines(`SELECT ${expression} FROM a`);
  expect(refs?.find((ref) => ref.name === "f")?.typed).toEqual(typed);
});

it("collects direct dependencies without interpreting values or guessing unknown syntax", () => {
  expect(postgresRoutines("SELECT 1")).toEqual([]);
  expect(postgresRoutines("SELECT * FROM t TABLESAMPLE sample_method(1)")).toBeNull();
  expect(
    postgresRoutines(
      "SELECT 'hidden'::lab.counter OPERATOR(lab.+) sum(id) OVER () FROM lab.orders",
    ),
  ).toEqual(
    expect.arrayContaining([
      { kind: "type", schema: "lab", name: "counter" },
      { kind: "operator", schema: "lab", name: "+", typed: [1, 2] },
      { kind: "call", name: "sum", args: 1, typed: [1] },
      { kind: "relation", schema: "lab", name: "orders" },
    ]),
  );
});

it("keeps a second projection inside the masked vocabulary", () => {
  for (const key of ["'private'", "k"]) {
    const masked = postgresInput(
      `WITH s AS (SELECT props ->> ${key} AS x FROM door) SELECT x FROM s`,
    )!;
    expect(plainInput(masked)).toBe("SELECT props ->> $1 FROM door");
  }
});

it("marks calls with only hidden arguments on the way to the output", () => {
  const hidden = (sql: string) =>
    postgresRoutines(sql)
      ?.filter((r) => r.hidden)
      .map((r) => r.name);
  expect(
    hidden(
      "SELECT f('x') AS tz, 1 + g('y'::text, CAST(8 AS int)), q.a FROM (SELECT h('x') AS a) q",
    ),
  ).toEqual(["f", "g", "h"]);
  expect(hidden("SELECT b.x FROM a CROSS JOIN (SELECT f('x') AS x) b")).toEqual(["f"]);
  expect(hidden("SELECT f(coalesce(NULL, 'x')), g(coalesce(col, 'x')) FROM t")).toEqual(["f"]);
  expect(hidden("SELECT f(current_date), g(1 + length(now()::text))")).toEqual([]);
  expect(hidden("SELECT 1 UNION ALL SELECT f('x') WHERE g('y')")).toEqual(["f"]);
  expect(hidden("VALUES (f('x'))")).toEqual(["f"]);
  expect(hidden("SELECT * FROM f('x')")).toEqual(["f"]);
  expect(hidden("SELECT f(CASE WHEN true THEN 'x' END), g((SELECT 'y'))")).toEqual(["f", "g"]);
  expect(hidden("SELECT count(*) FILTER (WHERE f('x')) FROM a JOIN b ON g('y')")).toEqual([]);
  expect(hidden("WITH v AS (SELECT lookup('a' || 'b') AS val) SELECT * FROM v")).toEqual([
    "lookup",
  ]);
  expect(
    hidden(
      "SELECT to_char(now(), 'd'), count(*), now(), date_trunc('day', created_at) FROM t WHERE d > to_date('1','d')",
    ),
  ).toEqual([]);
  expect(hidden("SELECT 1 WHERE EXISTS (SELECT f('x'))")).toEqual([]);
  expect(hidden("SELECT f(col) FROM t WHERE f('x') = 'y'")).toEqual([]);
});

it("counts call arguments from the grammar and leaves VARIADIC and WITHIN GROUP open", () => {
  const calls = (sql: string) =>
    postgresRoutines(sql)
      ?.filter((ref) => ref.kind === "call")
      .map(({ typed: _, ...ref }) => ref);
  expect(calls("SELECT count(*), now(), age(now()), age(now(), now()) FROM t")).toEqual([
    { kind: "call", name: "count", args: 0 },
    { kind: "call", name: "now", args: 0 },
    { kind: "call", name: "age", args: 1 },
    { kind: "call", name: "age", args: 2 },
  ]);
  expect(calls("SELECT make_interval(days => 1), string_agg(x, ',' ORDER BY y) FROM t")).toEqual([
    { kind: "call", name: "make_interval", args: 1, hidden: true },
    { kind: "call", name: "string_agg", args: 2 },
  ]);
  expect(
    calls(
      "SELECT concat(VARIADIC ARRAY['a']), percentile_cont(0.5) WITHIN GROUP (ORDER BY x) FROM t",
    ),
  ).toEqual([
    { kind: "call", name: "concat", hidden: true },
    { kind: "call", name: "percentile_cont", hidden: true },
  ]);
});

it("treats field notation as a one-argument call unless its base is a table row", () => {
  const fields = (sql: string) =>
    postgresRoutines(sql)
      ?.filter((ref) => ref.kind === "field")
      .map(({ typed: _, ...ref }) => ref);
  expect(fields("SELECT t.age FROM people t")).toEqual([{ kind: "field", name: "age" }]);
  expect(fields("SELECT ('x').ts_stat, (t.c).f FROM people t")).toEqual([
    { kind: "field", name: "ts_stat", args: 1, hidden: true },
    { kind: "field", name: "f", args: 1 },
    { kind: "field", name: "c" },
  ]);
  // A function in FROM can yield a scalar whole row.
  expect(fields("SELECT t.ts_stat FROM unnest(ARRAY['x']) t")).toEqual([
    { kind: "field", name: "ts_stat", args: 1 },
  ]);
});

it("keeps references with the FROM items visible in their clause", () => {
  const plan = postgresPermissions(
    "SELECT a.* FROM lab.t a JOIN other b ON b.id=a.id WHERE phone IS NOT NULL GROUP BY a.id ORDER BY b.cost",
  );
  expect(plan).toMatchObject({
    sources: [{ name: "t", schema: "lab" }, { name: "other" }],
    items: [
      { alias: "a", source: 0 },
      { alias: "b", source: 1 },
      { left: 0, right: 1 },
    ],
    fields: expect.arrayContaining([
      expect.objectContaining({ qualifier: "a", name: undefined, scope: [[2]] }),
      expect.objectContaining({ qualifier: "b", name: "id", scope: [[0, 1]] }),
      expect.objectContaining({ name: "phone", scope: [[2]] }),
      expect.objectContaining({ name: "cost", qualifier: "b", scope: [[2]] }),
    ]),
    read: true,
    unresolved: false,
  });
  expect(postgresPermissions("DELETE FROM t WHERE id = 1")).toMatchObject({
    read: false,
    fields: [{ name: "id" }],
  });
  expect(postgresPermissions("INSERT INTO t SELECT id FROM u")?.read).toBe(false);
  expect(
    postgresPermissions(
      "SELECT DISTINCT ON (b) a AS b FROM t GROUP BY a,b ORDER BY b, t.b",
    )?.fields.filter((f) => f.output),
  ).toHaveLength(2);
  expect(postgresPermissions("SELECT a FROM t UNION SELECT b FROM u")?.fields).toMatchObject([
    { name: "a", scope: [[0]] },
    { name: "b", scope: [[1]] },
  ]);
  expect(postgresPermissions("WITH t AS (SELECT x FROM t a(x)) SELECT * FROM t")?.sources).toEqual([
    { name: "t" },
  ]);
  expect(postgresPermissions("SELECT * FROM (SELECT * FROM t TABLESAMPLE SYSTEM(1)) x")).toBeNull();
  expect(postgresPermissions("SELECT FROM (")).toBeNull();
});

it("keeps only grammar relations when binding stops", () => {
  expect(postgresPermissions("SELECT phone FROM mydb.public.users")).toMatchObject({
    sources: [{ schema: "public", name: "users" }],
    items: [],
    fields: [],
    read: false,
    unresolved: true,
  });
  const insert = postgresPermissions(
    "INSERT INTO backups(users) SELECT to_jsonb(users) FROM users RETURNING users",
  );
  expect(insert?.fields).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "users", scope: [[1]] }),
      expect.objectContaining({ name: "users", scope: [[0]] }),
    ]),
  );
});

it("only trusts exact derived column lists", () => {
  const outputs = (query: string) =>
    postgresPermissions(`SELECT * FROM (${query}) s`)?.items.at(-1)?.outputs;
  for (const target of [
    "p.* AS phone",
    "(p).* AS phone",
    "lower(sku)",
    "sku::text",
    "CASE WHEN true THEN sku END",
    "ROW(sku)",
    "1+1",
  ]) {
    expect(outputs(`SELECT ${target} FROM products p`), target).toBeNull();
  }
  expect(outputs("SELECT p.* FROM products p UNION ALL SELECT * FROM products")).toBeNull();
  expect(outputs("SELECT lower(sku) AS a FROM products UNION ALL SELECT phone FROM users")).toEqual(
    ["a"],
  );
  expect(outputs("VALUES (1,2), (3,4)")).toEqual(["column1", "column2"]);
  const write = postgresPermissions(
    "WITH gone AS (DELETE FROM users RETURNING phone AS x) SELECT x FROM gone",
  );
  expect(write).toMatchObject({ read: false, unresolved: false, tablesOnly: true });
  expect(write?.items.at(-1)?.outputs).toBeNull();
});

it("checks each complete model input in the adapter's own units", async () => {
  const budget = { maxInput: 4, measure: (input: string) => Buffer.byteLength(input) };
  expect(await fits(budget, ["éé"])).toBe(true);
  expect(await fits(budget, ["ok", "éé!"])).toBe(false);
  expect(await fits({ ...budget, measure: () => Number.NaN }, ["ok"])).toBe(false);
  expect(await fits({ ...budget, maxInput: Number.POSITIVE_INFINITY }, ["ok"])).toBe(false);
});

// `^` stands before each name the driver must prove to be an excluded column. The last item is
// what the settled question still reads: null when nothing is left to ask about.
const excluded: [marked: string, left?: string | null][] = [
  ["SELECT ^company_left FROM members", null],
  ["SELECT ^public.members.company_left FROM public.members", null],
  ["SELECT ^company_left, api_token FROM members", "SELECT $1 , api_token FROM members"],
  ["SELECT ^company_left FROM members WHERE id = 4", "SELECT $1 FROM members WHERE id = $2"],
  ["SELECT ^company_left FROM members WHERE ^company_left > '2024' LIMIT 5", null],
  ["SELECT ^m.company_left AS company FROM members m ORDER BY ^company DESC", null],
  [
    "SELECT ^company_left company, company_name FROM members WHERE ^company_left IS NOT NULL ORDER BY ^company",
    "SELECT $1 , company_name FROM members WHERE $2 IS NOT NULL ORDER BY $3",
  ],
  // Inside parentheses the new name stays, and so does the question about it.
  ["SELECT (^company_left) AS company FROM members", "SELECT ( $1 ) AS company FROM members"],
  [
    `SELECT /* é */ ^"company_left" AS "société", 'é', company_name FROM members`,
    "SELECT $1 , $2 , company_name FROM members",
  ],
  // A computed value or a call can still hold anything.
  [
    "SELECT lower(^company_left) AS company, count(*) FROM members GROUP BY 1",
    "SELECT lower ( $1 ) AS company , count ( * ) FROM members GROUP BY $2",
  ],
  ["SELECT ^company_left::text AS email FROM members", "SELECT $1 :: text AS email FROM members"],
  ["SELECT ^company_left, current_user FROM members", "SELECT $1 , current_user FROM members"],
  [
    "SELECT CASE WHEN ^company_left IS NULL THEN 1 END FROM members",
    "SELECT CASE WHEN $1 IS NULL THEN $2 END FROM members",
  ],
  // The choice stays on its own table.
  [
    "SELECT ^m.company_left, t.company_left FROM members m JOIN teams t ON t.id = m.id",
    "SELECT $1 , t . company_left FROM members m JOIN teams t ON t . id = m . id",
  ],
  ["SELECT company_left FROM teams"],
  ["SELECT company_left FROM members JOIN teams ON true"],
  [
    "SELECT ^company_left FROM members m WHERE EXISTS (SELECT 1 FROM flags WHERE ^company_left = ^m.company_left)",
    null,
  ],
  // A merged key belongs to two columns.
  ["SELECT company_left, api_token FROM members JOIN flags USING (company_left)"],
  ["SELECT company_left FROM members NATURAL JOIN flags"],
  ["SELECT k.company_left FROM members JOIN flags USING (company_left) AS k"],
  [
    "SELECT ^m.company_left FROM members m JOIN flags f USING (company_left)",
    "SELECT $1 FROM members m JOIN flags f USING ( company_left )",
  ],
  // A star or a whole row is exempt only with every column behind it.
  ["SELECT * FROM members"],
  ["SELECT ^* FROM flags", null],
  ["SELECT ^f FROM flags f", null],
  ["SELECT m FROM members m"],
  ["SELECT * FROM flags, (SELECT lower(email) AS x FROM members) q"],
  ["SELECT * FROM flags, generate_series(1, 2) g"],
  ["SELECT company_left FROM flags, generate_series(1, 2) g"],
  [
    "SELECT ^f.*, label FROM flags f JOIN teams t ON true",
    "SELECT $1 , label FROM flags f JOIN teams t ON $2",
  ],
  // A bare copy carries the choice through a subquery, whatever name it gets.
  ["WITH q(x) AS (SELECT ^company_left FROM members) SELECT ^q.x FROM q", null],
  ["SELECT ^q.* FROM (SELECT ^company_left AS x FROM members) q", null],
  ["SELECT ^s.v FROM members m, LATERAL (SELECT ^m.company_left AS v) s", null],
  [
    "WITH q AS (SELECT ^company_left AS x, company_name AS y FROM members) SELECT ^x, y FROM q",
    "WITH q AS ( SELECT $1 , company_name AS y FROM members ) SELECT $2 , y FROM q",
  ],
  [
    "SELECT ^q.x, u.x FROM (SELECT ^company_left AS x FROM members) q, (SELECT email AS x FROM members) u",
    "SELECT $1 , u . x FROM ( SELECT $2 AS x FROM members ) q , ( SELECT email AS x FROM members ) u",
  ],
  [
    "SELECT x FROM (SELECT ^company_left AS x FROM members UNION ALL SELECT company_name FROM members) q",
    "SELECT x FROM ( SELECT $1 AS x FROM members UNION ALL SELECT company_name FROM members ) q",
  ],
  ["WITH members AS (SELECT label AS company_left FROM teams) SELECT company_left FROM members"],
  ["SELECT lower(x) FROM (SELECT * FROM members) q(x)"],
  // An alias never lends its column's choice, nor takes the one of a namesake.
  ["SELECT email AS company_left FROM members ORDER BY company_left"],
  ["SELECT email AS company_left, count(*) FROM members GROUP BY company_left"],
  ['SELECT "Company_left" FROM members'],
  // The statement has no place for the star that `TABLE` stands for.
  ["TABLE flags"],
  ["SELECT ^company_left FROM members UNION ALL TABLE flags"],
];

const places = (marked: string) =>
  marked
    .split("^")
    .slice(0, -1)
    .map((_, i, parts) => Buffer.byteLength(parts.slice(0, i + 1).join("")));

it("writes the plans the native tests read", async () => {
  // The driver's own tests bind these plans and must find the same places. The ordinary forms
  // come along, so that a plan the driver cannot read fails without a database.
  const cases = [
    ...excluded.map(([marked]) => ({ sql: marked.replaceAll("^", ""), places: places(marked) })),
    ...passes.map((sql) => ({ sql, places: [] })),
  ];
  const lines = cases.map(({ sql, places }) => {
    const plan = postgresPermissions(sql);
    expect(plan?.unresolved, sql).toBe(false);
    return JSON.stringify({ sql, places, plan });
  });
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
    "../../app/src-tauri/src/postgres/plans.jsonl",
  );
});

it.each(excluded.filter(([, left]) => left !== undefined))(
  "leaves out of a question only the names a person settled (%s)",
  (marked, left) => {
    const sql = marked.replaceAll("^", "");
    expect(postgresRemainder(sql, places(marked))).toBe(left);
  },
);

it("keeps the whole statement when a place cannot be found again", () => {
  const sql = "SELECT company_left, api_token FROM members";
  for (const at of [[1], [7, 1], [21, 8], [sql.length]])
    expect(postgresRemainder(sql, at)).toBeUndefined();
  expect(postgresRemainder("SELECT $1 FROM members", [7])).toBeUndefined();
  expect(postgresRemainder('SELECT "a\tb", company_left FROM t', [14])).toBeUndefined();
});

it("derives the second projection from what is left", () => {
  const sql =
    "WITH q AS (SELECT company_left AS x, company_name AS y FROM members) SELECT x, y FROM q";
  expect(plainInput(postgresInput(sql)!)).toBe("SELECT company_left , company_name FROM members");
  const left = postgresRemainder(sql, [18, sql.indexOf("x, y FROM q")]);
  expect(plainInput(left!)).toBe("SELECT company_name FROM members");
});
