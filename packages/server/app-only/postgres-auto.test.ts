import { beforeAll, expect, it } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse.js";
import { eligiblePostgres } from "./postgres-auto.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});
const table = {
  schema: "lab",
  name: "orders",
  plain: true,
  columns: ["id", "status", "email"],
  indexes: [{ unique: true, integerLookup: true, columns: ["id"] }],
};
const lookup = "SELECT o.status FROM lab.orders AS o WHERE o.id = 42";
it("requires a bounded read of named columns known to the catalog", () => {
  expect(eligiblePostgres(lookup, [table])).toBe(true);
  expect(eligiblePostgres("SELECT status FROM lab.orders LIMIT 5", [table])).toBe(true);
  for (const change of [
    { plain: false },
    { columns: ["id"] },
    { name: "other" },
    { schema: "else" },
    { indexes: null },
    { indexes: [{ unique: true, columns: ["id"] }] },
    { indexes: [{ unique: true, integerLookup: false, columns: ["id"] }] },
    { indexes: [{ unique: false, columns: ["id"] }] },
  ])
    expect(eligiblePostgres(lookup, [{ ...table, ...change }])).toBe(false);
  for (const absent of [null, undefined, [], [table, table]])
    expect(eligiblePostgres(lookup, absent)).toBe(false);
});
it.each([
  "SELECT * FROM lab.orders LIMIT 2",
  "SELECT id FROM lab.orders",
  "SELECT id FROM orders LIMIT 5",
  "SELECT id FROM lab.orders LIMIT 50000",
  "SELECT id FROM lab.orders WHERE status='ok'",
  "SELECT status FROM lab.orders WHERE id='1' LIMIT 1",
  "SELECT status FROM lab.orders WHERE id=1.5",
  "SELECT status FROM lab.orders WHERE id=9999999999",
  "SELECT id FROM lab.orders WHERE id=2 OR id=3",
  "SELECT email AS status FROM lab.orders WHERE id=2",
  "SELECT id FROM lab.orders LIMIT 1 FOR SHARE",
  "SELECT f(id) FROM lab.orders LIMIT 1",
  "WITH x AS (DELETE FROM lab.orders) SELECT id FROM lab.orders LIMIT 1",
  "SELECT id FROM lab.orders LIMIT 1; SELECT 1",
  "DELETE FROM lab.orders",
])("keeps uncertain reads and writes manual (%s)", (sql) => {
  expect(eligiblePostgres(sql, [table])).toBe(false);
});
