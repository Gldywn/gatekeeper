import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { formatSql } from "../../packages/sql/src/format.ts";
import { readPg, scanPg } from "../../packages/sql/src/pg/parse.ts";
import { demoSql } from "../src/demo-sql.ts";
import { loadModule, parseSync, scanSync } from "../src/pg-module.ts";

// CI builds before testing. The deferred grid is the largest asset at about 458 kB.
const assets = new URL("../dist/_astro/", import.meta.url);
test("built assets stay under 500 kB each and exclude WASM", { skip: !existsSync(assets) }, () => {
  for (const file of readdirSync(assets, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const bytes = readFileSync(join(file.parentPath, file.name));
    assert.ok(bytes.length <= 500_000, `${file.name} is ${bytes.length} bytes`);
    assert.ok(!bytes.includes("AGFzbQ"), `${file.name} contains inline WASM`);
  }
});

test("the frame replays PostgreSQL's parse and both scans for each supplied query", async () => {
  const queries = [
    "SELECT id, billing_email FROM invoices WHERE note = 'été </script>'",
    "UPDATE invoices SET status = 'void' WHERE id = 411 RETURNING id, status",
  ];
  const sample = await demoSql(queries);
  assert.ok(!sample.includes("<"));
  globalThis.document = { getElementById: () => ({ textContent: sample }) };
  loadModule();
  for (const sql of queries) {
    assert.deepEqual(parseSync(sql), readPg(sql).tree);
    for (const text of [sql, formatSql(sql, scanPg)]) {
      assert.deepEqual(scanSync(text).tokens, readPg(text).tokens);
    }
  }
  assert.throws(() => parseSync("SELECT 999"));
  assert.throws(() => scanSync("SELECT 999"));
});
