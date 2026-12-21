import { beforeAll, expect, it } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { fits } from "./decision-input.js";
import {
  postgresInput,
  postgresPermissions,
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
      { kind: "operator", schema: "lab", name: "+" },
      { kind: "call", name: "sum", args: 1 },
      { kind: "relation", schema: "lab", name: "orders" },
    ]),
  );
});

it("counts call arguments from the grammar and leaves VARIADIC and WITHIN GROUP open", () => {
  const calls = (sql: string) => postgresRoutines(sql)?.filter((ref) => ref.kind === "call");
  expect(calls("SELECT count(*), now(), age(now()), age(now(), now()) FROM t")).toEqual([
    { kind: "call", name: "count", args: 0 },
    { kind: "call", name: "now", args: 0 },
    { kind: "call", name: "age", args: 1 },
    { kind: "call", name: "age", args: 2 },
  ]);
  expect(calls("SELECT make_interval(days => 1), string_agg(x, ',' ORDER BY y) FROM t")).toEqual([
    { kind: "call", name: "make_interval", args: 1 },
    { kind: "call", name: "string_agg", args: 2 },
  ]);
  expect(
    calls(
      "SELECT concat(VARIADIC ARRAY['a']), percentile_cont(0.5) WITHIN GROUP (ORDER BY x) FROM t",
    ),
  ).toEqual([
    { kind: "call", name: "concat" },
    { kind: "call", name: "percentile_cont" },
  ]);
});

it("treats field notation as a one-argument call unless its base is a table row", () => {
  const fields = (sql: string) => postgresRoutines(sql)?.filter((ref) => ref.kind === "field");
  expect(fields("SELECT t.age FROM people t")).toEqual([{ kind: "field", name: "age" }]);
  expect(fields("SELECT ('x').ts_stat, (t.c).f FROM people t")).toEqual([
    { kind: "field", name: "ts_stat", args: 1 },
    { kind: "field", name: "f", args: 1 },
    { kind: "field", name: "c" },
  ]);
  // A function in FROM can yield a scalar whole row.
  expect(fields("SELECT t.ts_stat FROM unnest(ARRAY['x']) t")).toEqual([
    { kind: "field", name: "ts_stat", args: 1 },
  ]);
});

it("keeps qualified and unqualified references in every clause and flags extra scopes", () => {
  expect(
    postgresPermissions(
      "SELECT a.* FROM lab.t a JOIN other b ON b.id=a.id WHERE phone IS NOT NULL GROUP BY a.id ORDER BY b.cost",
    ),
  ).toEqual({
    sources: [
      { name: "t", schema: "lab", alias: "a" },
      { name: "other", alias: "b" },
    ],
    fields: expect.arrayContaining([
      { qualifier: "a" },
      { qualifier: "b", name: "id" },
      { name: "phone" },
      { name: "cost", qualifier: "b" },
    ]),
    unresolved: false,
    read: true,
  });
  expect(postgresPermissions("DELETE FROM t WHERE id = 1")).toMatchObject({
    read: false,
    fields: [{ name: "id" }],
  });
  expect(postgresPermissions("INSERT INTO t SELECT id FROM u")?.read).toBe(false);
  expect(postgresPermissions("SELECT * FROM t JOIN u USING(id)")?.fields).toContainEqual({
    name: "id",
    using: 1,
  });
  expect(
    postgresPermissions(
      "SELECT DISTINCT ON (b) a AS b FROM t GROUP BY a,b ORDER BY b, t.b",
    )?.fields.filter((f) => f.output),
  ).toEqual([
    { name: "b", output: true },
    { name: "b", output: true },
  ]);
  expect(
    postgresPermissions("SELECT a.id FROM a JOIN b USING(id) JOIN c USING(name) CROSS JOIN d")
      ?.sources,
  ).toEqual([
    { name: "a", joins: [1, 2] },
    { name: "b", joins: [1, -2] },
    { name: "c", joins: [-1] },
    { name: "d" },
  ]);
  expect(postgresPermissions("SELECT 1 FROM a JOIN b USING(id,id)")).toMatchObject({
    unresolved: true,
    fields: [{ name: "id", using: 1 }],
  });
  expect(postgresPermissions("SELECT x FROM (SELECT id AS x FROM t) s")?.unresolved).toBe(true);
  expect(postgresPermissions("SELECT * FROM t a(x)")?.unresolved).toBe(true);
  expect(postgresPermissions("SELECT a FROM t UNION SELECT b FROM u")?.unresolved).toBe(true);
});

it("checks each complete model input in the adapter's own units", async () => {
  const budget = { maxInput: 4, measure: (input: string) => Buffer.byteLength(input) };
  expect(await fits(budget, ["éé"])).toBe(true);
  expect(await fits(budget, ["ok", "éé!"])).toBe(false);
  expect(await fits({ ...budget, measure: () => Number.NaN }, ["ok"])).toBe(false);
  expect(await fits({ ...budget, maxInput: Number.POSITIVE_INFINITY }, ["ok"])).toBe(false);
});
