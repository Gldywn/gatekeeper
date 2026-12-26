import assert from "node:assert/strict";
import { beforeAll, test } from "vitest";
import { plainPg, renamedPg } from "./output";
import { loadPgParser } from "./parse";

beforeAll(async () => {
  assert(await loadPgParser());
});

const is = (sql: string, plain: string | null) => assert.equal(plainPg(sql), plain, sql);

test("the plain read shows what comes out, under its own names", () => {
  is(
    "WITH s AS (SELECT hof AS unit, pin AS item FROM tor), r AS (SELECT s.* FROM s) SELECT * FROM r",
    "SELECT hof , pin FROM tor",
  );
  is(
    "WITH s AS (SELECT a.pin AS x, b.name AS y FROM app.door a JOIN crew b ON a.id = b.door) SELECT x, y FROM s",
    "SELECT app . door . pin , crew . name FROM app . door , crew",
  );
});

test("several possible tables, a JSON key, a name to quote", () => {
  is(
    "WITH s AS (SELECT pin AS x FROM door JOIN crew USING (id)) SELECT x FROM s",
    "SELECT pin FROM door , crew",
  );
  is(
    "WITH s AS (SELECT props ->> $1 AS x, meta AS y FROM door) SELECT x, y FROM s",
    "SELECT props ->> $1 , meta FROM door",
  );
  is(
    'WITH s AS (SELECT "Pin" AS x, "order" AS y, "a b" AS z FROM "Door") SELECT * FROM s',
    'SELECT "Pin" , "order" , "a b" FROM "Door"',
  );
});

test("no second read when there is nothing to ask, or nobody can name it", () => {
  is("SELECT pin FROM door", null);
  is("WITH s AS (SELECT length(pin) AS x FROM door) SELECT x FROM s", null);
  is("SELECT z.pin FROM door", null);
});

const q = "WITH q AS (SELECT id, pin AS x, length(pin) AS n FROM latch) ";
const traces = (sql: string, names: string[]) => assert.deepEqual(renamedPg(sql), names, sql);

test("a column handed over under another name is named, through steps, stars and unions", () => {
  traces(`${q}SELECT x FROM q`, ["latch.pin"]);
  traces(`${q}, r AS (SELECT q.*, rank() OVER (ORDER BY x) AS k FROM q) SELECT r.* FROM r`, [
    "latch.id",
    "latch.pin",
  ]);
  traces(`${q}SELECT id FROM q UNION ALL SELECT x FROM q`, ["latch.pin"]);
  traces(`${q}SELECT q.x, b.pin FROM q CROSS JOIN board b`, ["latch.pin"]);
  traces("WITH q AS (SELECT props ->> $1 AS x FROM app.latch) SELECT x FROM q", [
    "app.latch.props",
  ]);
  traces("WITH q AS (SELECT pin AS x FROM latch JOIN door USING (id)) SELECT x FROM q", ["pin"]);
});

test("a table's name is not a column's, and a name with a dot stays one name", () => {
  traces("WITH q AS (SELECT pin AS x FROM latch) SELECT pin.x FROM q pin", ["latch.pin"]);
  traces('WITH q AS (SELECT pin AS x FROM "front.door") SELECT x FROM q', ['"front.door".pin']);
});

test("nothing is added when the statement already says it", () => {
  for (const sql of [
    "SELECT pin AS x FROM latch",
    "SELECT * FROM latch",
    `${q}SELECT id FROM q`,
    `${q}SELECT n FROM q`,
    `${q}SELECT count(x) FROM q`,
    `${q}SELECT id FROM q WHERE x = $1`,
    "SELECT g FROM generate_series($1, $2) g",
  ])
    traces(sql, []);
});

test("a source nobody can name is said, never guessed", () => {
  traces("SELECT z.pin FROM latch", ["?"]);
  const carried = renamedPg(
    "WITH RECURSIVE t AS (SELECT id, pin AS x FROM d UNION ALL SELECT d.id, t.x FROM d JOIN t ON d.up = t.id) SELECT x FROM t",
  );
  assert(carried?.includes("?") && carried.includes("d.pin"));
});
