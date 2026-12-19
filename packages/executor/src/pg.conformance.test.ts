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
  });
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
  it("holds built-ins that run SQL text or read a named relation before dispatch", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresRoutines } = await import("../../server/app-only/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const executor = native(target);
    const auto = (sql: string) => {
      const request = {
        attemptId: crypto.randomUUID(),
        access: "read" as const,
        sql,
        deadline: Date.now() + 10000,
        timeoutMs: 5000,
        maxRows: 10,
        maxBytes: 1000,
        routineCheck: postgresRoutines(sql),
      };
      return executor.run(request);
    };
    const held = (name: string) => ({
      ok: false,
      dispatched: false,
      kind: "routines",
      finding: `Auto mode can’t check ${name}. Review required.`,
    });
    try {
      for (const [sql, name] of [
        ["SELECT query_to_xml('select phone from users', true, true, '')", "query_to_xml"],
        ["SELECT pg_catalog.query_to_xmlschema('select 1', true, true, '')", "query_to_xmlschema"],
        ["SELECT id, table_to_xml('users', true, true, '') FROM users", "table_to_xml"],
        ["SELECT schema_to_xml('public', true, true, '')", "schema_to_xml"],
        ["SELECT database_to_xml(true, true, '')", "database_to_xml"],
        ["SELECT cursor_to_xml('gatekeeper_read', 1, true, true, '')", "cursor_to_xml"],
        ["SELECT ts_stat('select to_tsvector(email) from users')", "ts_stat"],
        ["SELECT ts_rewrite('a'::tsquery, 'select ''a''::tsquery, ''b''::tsquery')", "ts_rewrite"],
        ["SELECT lo_get(1)", "lo_get"],
        // Field notation calls a routine with its base value, whatever the base type.
        ["SELECT ('select to_tsvector(email) from users').ts_stat", "ts_stat"],
        ["SELECT (0).lo_get", "lo_get"],
        ["SELECT t.ts_stat FROM unnest(ARRAY['select 1']) t", "ts_stat"],
        // Documented false holds: a restricted overload with the same count, or session state.
        ["SELECT age(now())", "age"],
        ["SELECT id FROM users ORDER BY random() LIMIT 1", "random"],
        ["SELECT current_schema()", "current_schema"],
        ["SELECT pg_backend_pid()", "pg_backend_pid"],
        ["SELECT pg_get_viewdef('permission_fixtures.visible')", "pg_get_viewdef"],
      ])
        expect(await auto(sql), sql).toMatchObject(held(name));
      for (const sql of [
        "SELECT age(now(), now() - interval '1 day')",
        "SELECT ts_rewrite('a'::tsquery, 'a'::tsquery, 'b'::tsquery)",
        "SELECT make_interval(days => 1), concat('a', 'b'), count(*) FROM users",
        "SELECT pg_relation_size('users'), pg_get_indexdef('users_pkey'::regclass)",
        "SELECT lower(email), now() FROM users LIMIT 1",
        // Field notation passes one row value, which no routine Auto mode holds accepts.
        "SELECT t.age, t.random FROM (SELECT 1 AS age, 2 AS random) t",
      ])
        expect(await auto(sql), sql).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
  });
  it("holds code that views, policies, indexes and constraints run before dispatch", async () => {
    const { loadPgParser } = await import("../../plugin/src/sql/pg/parse.ts");
    const { postgresPermissions, postgresRoutines } = await import(
      "../../server/app-only/postgres-input.ts"
    );
    expect(await loadPgParser()).toBe(true);
    const owner = native(target);
    const reader = native(target, undefined, "permission_view_reader");
    const auto = (sql: string, runner = owner) => {
      const request = {
        attemptId: crypto.randomUUID(),
        access: "read" as const,
        sql,
        deadline: Date.now() + 10000,
        timeoutMs: 5000,
        maxRows: 10,
        maxBytes: 1000,
        routineCheck: postgresRoutines(sql),
        permissionCheck: { plan: postgresPermissions(sql), marks: [] },
      };
      return runner.run(request);
    };
    const held = { ok: false, dispatched: false, kind: "routines" };
    const added = (name: string) => ({
      ...held,
      finding: `code_fixtures.${name} isn’t built into PostgreSQL. Review required.`,
    });
    try {
      expect(await auto("SELECT id FROM code_fixtures.plain")).toMatchObject({ ok: true });
      expect(await auto("SELECT id FROM code_fixtures.computed")).toMatchObject(added("tenant"));
      // Documented limit: PostgreSQL records no dependency on a pinned built-in such as random().
      expect(await auto("SELECT id FROM code_fixtures.sampled")).toMatchObject({ ok: true });
      // Row security applies to the reader, not to the owner.
      expect(await auto("SELECT id FROM code_fixtures.notes")).toMatchObject({ ok: true });
      const policy = await auto("SELECT id FROM code_fixtures.notes", reader);
      expect(policy).toMatchObject(added("tenant"));
      // A routine hold, not a permission hit: Remember mode counts nothing.
      expect(policy).not.toHaveProperty("permissions");
      // Through a view, the check cannot tell whose policies apply and holds.
      expect(await auto("SELECT id FROM code_fixtures.note_ids")).toMatchObject(added("tenant"));
      expect(await auto("SELECT id FROM code_fixtures.indexed")).toMatchObject(added("always"));
      expect(await auto("SELECT id FROM code_fixtures.checked")).toMatchObject(added("always"));
      // Only policies a read applies count: no write policy, no policy of another role.
      expect(await auto("SELECT id FROM code_fixtures.writes", reader)).toMatchObject({ ok: true });
      // Code runs at any depth: a policy reading a protected table or a view, planner
      // expressions of a partition key or statistics, and a domain cast inside a view.
      expect(await auto("SELECT id FROM code_fixtures.docs")).toMatchObject({ ok: true });
      expect(await auto("SELECT id FROM code_fixtures.docs", reader)).toMatchObject(
        added("tenant"),
      );
      expect(await auto("SELECT id FROM code_fixtures.listed", reader)).toMatchObject(
        added("tenant"),
      );
      expect(await auto("SELECT id FROM code_fixtures.parted")).toMatchObject(added("shift"));
      expect(await auto("SELECT id FROM code_fixtures.measured")).toMatchObject(added("shift"));
      expect(await auto("SELECT id FROM code_fixtures.casted")).toMatchObject(added("always"));
      // A policy that reads a partitioned table runs the code of its partitions too.
      expect(await auto("SELECT id FROM code_fixtures.shared", reader)).toMatchObject(
        added("shift"),
      );
      // A composite type runs the code of its fields, here a domain constraint.
      expect(await auto("SELECT v FROM code_fixtures.paired")).toMatchObject(added("always"));
      // A partition key sorts its bounds with its operator class.
      expect(await auto("SELECT id FROM code_fixtures.ordered")).toMatchObject(added("compare"));
      // A policy granted to a group of the login applies.
      expect(await auto("SELECT id FROM code_fixtures.grouped", reader)).toMatchObject(
        added("always"),
      );
      // A view elsewhere in the statement leaves the login's policies alone, and a
      // materialized view runs none of its definition.
      expect(
        await auto(
          "SELECT w.id FROM code_fixtures.writes w CROSS JOIN code_fixtures.region_ids r",
          reader,
        ),
      ).toMatchObject({ ok: true });
      expect(await auto("SELECT id FROM code_fixtures.snapshot")).toMatchObject({ ok: true });
    } finally {
      await owner.close();
      await reader.close();
    }
  });
}

// Auto mode holds built-ins that PostgreSQL does not mark parallel safe. A server version
// that marks one of these SQL-text or relation-name executors safe must fail here.
describe.skipIf(!target)("pg: markings Auto mode relies on", () => {
  const executor = target && createPgExecutor(target);
  afterAll(() => executor?.close());

  it("keeps every built-in that runs SQL text or reads a named relation parallel restricted", async () => {
    const result = await executor!.run({
      attemptId: `markings-${Date.now()}`,
      sql: `SELECT p.oid::regprocedure::text, p.proparallel FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'pg_catalog'::regnamespace
          AND (p.proname ~ '^(query|cursor|table|schema|database)_to_xml' OR p.proname IN ('ts_stat', 'ts_rewrite'))
        ORDER BY 1`,
      access: "read",
      deadline: Date.now() + 60_000,
      timeoutMs: 10_000,
      maxRows: 100,
      maxBytes: 100_000,
    });
    expect(result).toMatchObject({ ok: true });
    const rows = (result as { rows: string[][] }).rows;
    expect(rows).toHaveLength(18);
    expect(rows.filter(([, marking]) => marking === "s").map(([routine]) => routine)).toEqual([
      "ts_rewrite(tsquery,tsquery,tsquery)",
    ]);
  });

  it("keeps a row value out of every built-in that is not parallel safe", async () => {
    // The check lets field notation (row.name) through on this fact.
    expect(
      await executor!.run({
        attemptId: `row-argument-${Date.now()}`,
        sql: `SELECT p.oid::regprocedure::text FROM pg_catalog.pg_proc p
          WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proparallel <> 's'
            AND p.pronargs >= 1 AND p.pronargs - p.pronargdefaults <= 1
            AND p.proargtypes[0] IN ('record'::regtype, '"any"'::regtype, 'anyelement'::regtype,
              'anycompatible'::regtype, 'anynonarray'::regtype, 'anycompatiblenonarray'::regtype)`,
        access: "read",
        deadline: Date.now() + 60_000,
        timeoutMs: 10_000,
        maxRows: 100,
        maxBytes: 100_000,
      }),
    ).toMatchObject({ ok: true, rows: [] });
  });
});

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
