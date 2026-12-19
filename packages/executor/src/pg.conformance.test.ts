import { afterAll, describe, expect, it } from "vitest";
import { conformance } from "./conformance.ts";
import type { ExecutorConfig } from "./contract.ts";
import { native, nativeFacts, nativeStructure } from "./native-adapter.ts";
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
    const auto = (sql: string, marks: object[] = [phone], runner = executor) => {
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
      return runner.run(request);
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
          permissions: {
            hits: [{ table: "users", column: "phone", property: "always_ask" }],
            columns: expect.arrayContaining([
              { schema: "public", table: "users", column: "phone" },
            ]),
          },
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
      expect(
        await auto("SELECT a.id FROM users a CROSS JOIN users b LIMIT 1", [
          table,
          { ...table, column: "id", value: false },
        ]),
      ).toMatchObject({ ...held, permissions: { hits: [{ table: "users" }] } });
      expect(await auto("SELECT missing FROM users")).toMatchObject({
        ...held,
        permissions: { unresolved: true },
      });
      expect(await auto("SELECT id FROM missing")).toMatchObject(held);
      expect(await auto("SELECT 1 UNION SELECT 2", [])).toMatchObject({
        ...held,
        permissions: { unresolved: true },
      });
      expect(await auto("SELECT tablename FROM pg_catalog.pg_tables")).toMatchObject(held);
      expect
        .soft(
          await auto("SELECT relname FROM pg_catalog.pg_class", [
            { ...table, schema: "pg_catalog", table: "pg_class", column: "relname" },
          ]),
        )
        .toMatchObject({ ...held, permissions: { columns: [], unresolved: false } });
      expect
        .soft(
          nativeStructure(target, {
            plan: postgresPermissions("DELETE FROM users WHERE phone IS NOT NULL"),
            marks: [phone],
          }),
        )
        .toMatchObject({
          permissions: { columns: [], hits: [{ column: "phone" }] },
        });
      const schema = "permission_fixtures";
      const limited = native(target, undefined, "permission_view_reader");
      try {
        expect
          .soft(
            await auto(
              `SELECT id FROM ${schema}.visible`,
              [{ ...phone, property: "personal_data" }],
              limited,
            ),
          )
          .toMatchObject({
            ...held,
            permissions: {
              hits: [{ table: "users", column: "phone" }],
              columns: [{ schema, table: "visible", column: "id" }],
            },
          });
      } finally {
        await limited.close();
      }
      for (const [view, column] of [
        ["visible", "id"],
        ["people", "person"],
      ])
        expect(await auto(`SELECT ${column} FROM ${schema}.${view}`)).toMatchObject({
          ...held,
          permissions: {
            hits: [{ table: "users", column: "phone" }],
            columns: [{ schema, table: view, column }],
          },
        });
      expect(
        await auto(`SELECT * FROM ${schema}.visible`, [{ ...phone, property: "personal_data" }]),
      ).toMatchObject({
        ...held,
        permissions: {
          columns: expect.arrayContaining([
            { schema, table: "visible", column: "id" },
            { schema: "public", table: "users", column: "phone", indirect: ["personal_data"] },
          ]),
        },
      });
      for (const [from, protectedTable] of [
        ["parent", "child"],
        ["child", "parent"],
      ]) {
        expect(
          await auto(`SELECT id FROM ${schema}.${from}`, [
            { ...table, schema, table: protectedTable, column: "id" },
          ]),
        ).toMatchObject({
          ...held,
          permissions: {
            hits: [{ table: protectedTable }],
            columns: [{ schema, table: from, column: "id" }],
          },
        });
      }
      expect(await auto("SELECT 1")).toMatchObject({ ok: true });
      expect(await auto("SELECT phone FROM users", [])).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
    // About thirty reads in sequence, each with its own login and catalog check: 3 to 4 s
    // on a hosted runner, and past the 5 s default on a slower one.
  }, 20_000);
  it("attributes a USING key to its join operands while checking every protected target", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresPermissions } = await import("../../server/app-only/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const plan = postgresPermissions(
      "SELECT u.id FROM users u JOIN products p USING (id) CROSS JOIN permission_fixtures.parent",
    );
    const mark = {
      schema: "permission_fixtures",
      table: "parent",
      column: "id",
      property: "always_ask",
      value: true,
    };
    const child = { ...mark, table: "child", property: "personal_data" };
    const { permissions } = nativeStructure(target, { plan, marks: [mark, child] });
    expect(permissions.unresolved).toBe(false);
    expect(permissions.hits).toMatchObject([
      { table: "child", property: "personal_data" },
      { table: "parent", property: "always_ask" },
    ]);
    expect(permissions.columns).toHaveLength(2);
    for (const table of ["users", "products"])
      expect(permissions.columns).toContainEqual({ schema: "public", table, column: "id" });
    const actual = nativeStructure(target, {
      plan: postgresPermissions("SELECT id FROM permission_fixtures.parent"),
      marks: [child],
    });
    expect(actual.permissions.columns).toContainEqual({
      schema: "permission_fixtures",
      table: "child",
      column: "id",
      indirect: ["personal_data"],
    });
  });
  it("resolves a USING key on both operands, including nested joins", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresPermissions } = await import("../../server/app-only/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const resolve = (from: string) =>
      nativeStructure(target, {
        plan: postgresPermissions(`SELECT a.id FROM ${from}`),
        marks: [],
      }).permissions;
    for (const from of [
      "users a JOIN products b USING(phone) CROSS JOIN users c",
      "products a JOIN users b USING(phone)",
      "(users a CROSS JOIN products b) JOIN users c USING(id)",
      "((users a JOIN products b USING(id, id)) CROSS JOIN users c) JOIN products d USING(id)",
    ])
      expect(resolve(from)).toMatchObject({ unresolved: true, columns: [] });
    for (const from of [
      "users a JOIN products b USING(id) JOIN permission_fixtures.parent c USING(id)",
      "users a JOIN (products b JOIN permission_fixtures.parent c USING(id)) USING(id)",
    ]) {
      const permissions = resolve(from);
      expect(permissions.unresolved).toBe(false);
      expect(permissions.columns).toHaveLength(3);
    }
  });
  it("does not attribute a sort by output alias to a namesake input column", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresPermissions } = await import("../../server/app-only/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const plan = postgresPermissions("SELECT id AS phone FROM users ORDER BY phone");
    const mark = {
      schema: "public",
      table: "users",
      column: "phone",
      property: "personal_data",
      value: true,
    };
    const { permissions } = nativeStructure(target, { plan, marks: [mark] });
    expect(permissions.unresolved).toBe(false);
    expect(permissions.hits).toMatchObject([{ column: "phone", property: "personal_data" }]);
    expect(permissions.columns).toEqual([{ schema: "public", table: "users", column: "id" }]);
  });
  it("counts, streams and validates the permission catalog under the read role", () => {
    const schema = "permission_fixtures";
    const table = { schema, table: "parent", column: "id" };
    const read = (catalog: object) => nativeStructure(target, { catalog });
    const tables = read({ count: false, targets: null });
    expect(tables).toHaveLength(read({ count: true, targets: null }));
    for (const name of ["parent", "child", "visible"])
      expect(tables).toContainEqual({ schema, table: name, columns: ["id"] });
    expect(read({ targets: [table, { ...table, table: "absent" }] })).toEqual([
      { schema, table: "parent", columns: ["id"] },
    ]);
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
