import { afterAll, describe, expect, it } from "vitest";
import { conformance } from "./conformance.ts";
import type { ExecutorConfig } from "./contract.ts";
import { native, nativeFacts } from "./native-adapter.ts";
import { createPgExecutor } from "./pg.ts";

// The synthetic database of test-db/compose.yaml; without a port the suite reports as skipped.
const port = process.env.GATEKEEPER_TEST_PG_PORT;
const target: ExecutorConfig | undefined = port
  ? {
      host: "127.0.0.1",
      port: Number(port),
      database: "gatekeeper_test",
      user: "gatekeeper_test",
      password: "gatekeeper_test",
      tls: { mode: "disable" },
      connectTimeoutMs: 5_000,
    }
  : undefined;

conformance({ name: "pg", create: createPgExecutor, target });
if (process.env.GATEKEEPER_TEST_NATIVE === "1") {
  if (!target) throw new Error("Missing conformance target");
  conformance({ name: "libpq", create: native, target, prepareCode: "0A000" });
  it("holds protected references before dispatch and honors independent column exceptions", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresPermissions } = await import("../../server/app-only/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const executor = native(target);
    const table = { schema: "public", table: "users", property: "always_ask", value: true };
    const phone = { ...table, column: "phone" };
    const auto = (sql: string, marks: object[] = [phone]) => {
      const request = {
        attemptId: crypto.randomUUID(),
        access: "read" as const,
        sql,
        deadline: Date.now() + 10000,
        timeoutMs: 5000,
        maxRows: 10,
        maxBytes: 1000,
        permissionCheck: { plan: postgresPermissions(sql), marks },
      };
      return executor.run(request);
    };
    const held = { ok: false, dispatched: false, kind: "permissions" };
    try {
      for (const sql of [
        "SELECT id FROM users WHERE phone IS NOT NULL",
        "SELECT u.id FROM public.users u JOIN users v ON u.phone=v.email",
        "SELECT id FROM users ORDER BY phone",
        "SELECT count(*) FROM users GROUP BY phone",
        "SELECT * FROM users",
        "SELECT u.* FROM users u",
        "SELECT u.id FROM users u JOIN users v USING(phone)",
      ])
        expect(await auto(sql), sql).toMatchObject({
          ...held,
          permissions: { hits: [{ table: "users", column: "phone", property: "always_ask" }] },
        });
      expect(await auto("SELECT id FROM users")).toMatchObject({ ok: true });
      expect(
        await auto("SELECT id FROM users", [table, { ...table, column: "id", value: false }]),
      ).toMatchObject({ ok: true });
      for (const property of ["client_data", "personal_data"]) {
        expect(
          await auto("SELECT id FROM users", [
            table,
            { ...table, column: "id", value: false },
            { ...table, property },
          ]),
        ).toMatchObject({ ...held, permissions: { hits: [{ property }] } });
      }
      expect(await auto("SELECT count(*) FROM users", [table])).toMatchObject(held);
      expect(await auto("SELECT missing FROM users")).toMatchObject({
        ...held,
        permissions: { unresolved: true },
      });
      expect(await auto("SELECT id FROM missing")).toMatchObject(held);
      expect(await auto("SELECT tablename FROM pg_catalog.pg_tables")).toMatchObject(held);
      if (
        process.env.GATEKEEPER_DISPOSABLE_PG_PORT === port &&
        Number(port) >= 10240 &&
        port !== "54329"
      ) {
        const { default: pg } = await import("pg");
        const setup = new pg.Client({ ...target, connectionTimeoutMillis: 3000 });
        const schema = `permissions_${crypto.randomUUID().replaceAll("-", "")}`;
        await setup.connect();
        try {
          await setup.query(`CREATE SCHEMA ${schema};
            CREATE VIEW ${schema}.visible AS SELECT id FROM public.users WHERE phone IS NOT NULL;
            CREATE VIEW ${schema}.people AS SELECT u AS person FROM public.users u;
            CREATE TABLE ${schema}.parent (id int) PARTITION BY LIST (id);
            CREATE TABLE ${schema}.child PARTITION OF ${schema}.parent DEFAULT;`);
          expect(await auto(`SELECT id FROM ${schema}.visible`)).toMatchObject({
            ...held,
            permissions: { hits: [{ table: "users", column: "phone" }] },
          });
          expect(await auto(`SELECT person FROM ${schema}.people`)).toMatchObject({
            ...held,
            permissions: { hits: [{ table: "users", column: "phone" }] },
          });
          for (const [from, protectedTable] of [
            ["parent", "child"],
            ["child", "parent"],
          ]) {
            expect(
              await auto(`SELECT id FROM ${schema}.${from}`, [
                { ...table, schema, table: protectedTable, column: "id" },
              ]),
            ).toMatchObject({ ...held, permissions: { hits: [{ table: protectedTable }] } });
          }
        } finally {
          await setup.end();
        }
      }
      expect(await auto("SELECT 1")).toMatchObject({ ok: true });
      expect(await auto("SELECT phone FROM users", [])).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
  });
  it("finds review columns in the original search path under the read role", () => {
    expect(nativeFacts(target, "products")).toMatchObject([
      { name: "products", columns: expect.arrayContaining(["id", "sku"]) },
    ]);
  });
}

// Settings of this executor's sessions, beyond the contract: the server applies the startup ones.
describe.skipIf(!target)("pg: session settings", () => {
  const executor = target && createPgExecutor(target);
  afterAll(() => executor?.close());

  it("runs with read-only as the default and an idle limit inside the transaction", async () => {
    expect(
      await executor!.run({
        attemptId: `settings-${Date.now()}`,
        sql: `select current_setting('default_transaction_read_only'),
                     current_setting('idle_in_transaction_session_timeout')`,
        access: "read",
        deadline: Date.now() + 60_000,
        timeoutMs: 10_000,
        maxRows: 10,
        maxBytes: 1_000,
      }),
    ).toMatchObject({ ok: true, rows: [["on", "5s"]] });
  });
});
