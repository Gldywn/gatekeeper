import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { sanitizeSchema } from "../../service/src/schema.ts";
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

it.skipIf(!target)("lists enum labels in type order only on readable columns", async () => {
  const db = new pg.Client(target);
  const query = new URL("../../app/src-tauri/src/postgres/structure.sql", import.meta.url);
  const labels = Array.from({ length: 500 }, (_, i) => `v${i}`);
  await db.connect();
  try {
    await db.query(`
      BEGIN;
      CREATE ROLE enum_reader;
      CREATE SCHEMA shop;
      CREATE SCHEMA kinds;
      CREATE TYPE kinds.state AS ENUM ('paid', 'cancelled', '');
      ALTER TYPE kinds.state ADD VALUE 'draft' BEFORE 'paid';
      CREATE TYPE shop.state AS ENUM ('hidden');
      CREATE DOMAIN shop.status AS kinds.state;
      CREATE TYPE shop.code AS ENUM (${labels.map((v) => `'${v}'`).join(",")});
      CREATE TABLE shop.orders (state kinds.state, history kinds.state[], status shop.status, code shop.code);
      CREATE TABLE shop.restricted (id int, secret shop.state);
      GRANT USAGE ON SCHEMA shop, kinds TO enum_reader;
      GRANT SELECT ON shop.orders TO enum_reader;
      GRANT SELECT (id) ON shop.restricted TO enum_reader;
      SET LOCAL ROLE enum_reader;
      SET LOCAL search_path = pg_catalog;
    `);
    const { rows } = await db.query(readFileSync(query, "utf8"));
    const tables = rows.map((r) => r.json_build_object).filter((t) => t.schema === "shop");
    expect(tables[0].columns[3].enum.values).toHaveLength(101);
    expect(tables[1]).toMatchObject({
      name: "restricted",
      incomplete: true,
      columns: [{ name: "id" }],
    });
    expect(JSON.stringify(tables)).not.toMatch(/secret|hidden/);
    const [orders] = sanitizeSchema({ tables }).tables;
    const state = { values: ["draft", "paid", "cancelled", ""] };
    expect(orders.incomplete).toBeUndefined();
    expect(orders.columns.map((c) => c.enum)).toEqual([
      state,
      state,
      state,
      { values: labels.slice(0, 100), incomplete: true },
    ]);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

it.skipIf(!target)("lists the values of a CHECK about one readable column", async () => {
  const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
  expect(await loadPgParser()).toBe(true);
  const db = new pg.Client(target);
  const query = new URL("../../app/src-tauri/src/postgres/structure.sql", import.meta.url);
  await db.connect();
  try {
    await db.query(`
      BEGIN;
      CREATE ROLE check_reader;
      CREATE SCHEMA shop;
      CREATE TYPE shop.state AS ENUM ('draft', 'paid', 'void');
      CREATE DOMAIN shop.status AS text CHECK (VALUE IN ('open', 'closed'));
      CREATE DOMAIN shop.code AS varchar(10) CHECK (VALUE = 'a' OR VALUE = 'b');
      CREATE TABLE shop.lists (
        a text CHECK (a IN ('new', 'paid')),
        b text CHECK (b = ANY (ARRAY['new', 'paid'])),
        c text CHECK (c = 'new' OR c = 'paid' OR c IN ('sent', '')),
        d varchar(20) CHECK (d IN ('new', 'paid')),
        e varchar CHECK (e = 'new' OR e = 'paid'),
        f char(3) CHECK (f IN ('a', 'b')),
        g int CHECK (g IN (0, 1, -3)),
        h smallint CHECK (h = 1 OR h = -2),
        i bigint CHECK (i IN (1, 9999999999, -1)),
        j numeric(5, 2) CHECK (j IN (1, 2.50, -0.5)),
        k date CHECK (k IN ('2026-01-01', '2026-01-02')),
        "Order ""State""" text CHECK ("Order ""State""" IN ('it''s', '"x"', 'back\\slash', 'é')),
        value text CHECK (value IN ('a', 'b')),
        l shop.status,
        m shop.code,
        n int CHECK (n IN (1, 2)) CHECK (n > 0)
      );
      CREATE TABLE shop.others (
        a int CHECK (a BETWEEN 1 AND 3),
        b text CHECK (lower(b) IN ('a', 'b')),
        c text CHECK (c IN ('a', NULL)),
        d text CHECK (d IN ('a', 'b') OR d LIKE 'x%'),
        e text CHECK (e NOT IN ('a', 'b')),
        f text CHECK (f = 'acme'),
        g text CHECK (g IN ('a', 'b')) CHECK (g IN ('b', 'c')),
        h text,
        i text,
        j shop.state CHECK (j IN ('draft', 'paid')),
        k text,
        CHECK (h IN ('a', 'b') OR i IN ('a', 'b'))
      );
      ALTER TABLE shop.others ADD CHECK (k IN ('a', 'b')) NOT VALID;
      CREATE TABLE shop.plain (id int);
      CREATE TABLE shop.events (kind text CHECK (kind IN ('in', 'out')), tenant text);
      CREATE TABLE shop.events_1 (CHECK (tenant IN ('acme', 'globex'))) INHERITS (shop.events);
      CREATE TABLE shop.logs (kind text CHECK (kind IN ('in', 'out')), tenant text, s shop.status)
        PARTITION BY LIST (tenant);
      CREATE TABLE shop.logs_1 (LIKE shop.logs INCLUDING CONSTRAINTS,
        CHECK (tenant IN ('acme', 'globex'))) PARTITION BY LIST (kind);
      ALTER TABLE shop.logs ATTACH PARTITION shop.logs_1 FOR VALUES IN ('acme', 'globex');
      CREATE TABLE shop.logs_1_in PARTITION OF shop.logs_1 FOR VALUES IN ('in');
      CREATE TABLE shop.restricted (id int, secret text CHECK (secret IN ('hidden', 'other')));
      GRANT USAGE ON SCHEMA shop TO check_reader;
      GRANT SELECT ON ALL TABLES IN SCHEMA shop TO check_reader;
      REVOKE SELECT ON shop.restricted FROM check_reader;
      GRANT SELECT (id) ON shop.restricted TO check_reader;
      SET LOCAL ROLE check_reader;
      SET LOCAL search_path = pg_catalog;
    `);
    const { rows } = await db.query(readFileSync(query, "utf8"));
    const raw = rows.map((r) => r.json_build_object).filter((t) => t.schema === "shop");
    expect(JSON.stringify(raw)).not.toMatch(/acme'::text, 'globex|secret|hidden/);
    expect(raw.find((t) => t.name === "plain").columns).toEqual([
      { name: "id", type: "integer", primaryKey: false },
    ]);
    const { tables } = sanitizeSchema({ tables: raw });
    const values = (name: string) =>
      Object.fromEntries(
        (tables.find((t) => t.name === name)?.columns ?? [])
          .filter((c) => c.enum)
          .map((c) => [c.name, c.enum?.values]),
      );
    expect(values("lists")).toEqual({
      a: ["new", "paid"],
      b: ["new", "paid"],
      c: ["new", "paid", "sent", ""],
      d: ["new", "paid"],
      e: ["new", "paid"],
      f: ["a", "b"],
      g: ["0", "1", "-3"],
      h: ["1", "-2"],
      i: ["1", "9999999999", "-1"],
      j: ["1", "2.50", "-0.5"],
      k: ["2026-01-01", "2026-01-02"],
      'Order "State"': ["it's", '"x"', "back\\slash", "é"],
      value: ["a", "b"],
      l: ["open", "closed"],
      m: ["a", "b"],
      n: ["1", "2"],
    });
    expect(values("others")).toEqual({ j: ["draft", "paid", "void"] });
    // A partition by hand or by PostgreSQL, at any level, can name whose rows it holds.
    expect(values("events")).toEqual({ kind: ["in", "out"] });
    expect(values("events_1")).toEqual({});
    expect(values("logs")).toEqual({ kind: ["in", "out"], s: ["open", "closed"] });
    for (const name of ["logs_1", "logs_1_in"])
      expect(values(name)).toEqual({ s: ["open", "closed"] });
    expect(values("restricted")).toEqual({});
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

conformance({ name: "pg", create: createPgExecutor, target });
if (process.env.GATEKEEPER_TEST_NATIVE === "1") {
  if (!target) throw new Error("Missing conformance target");
  conformance({ name: "libpq", create: native, target, prepareCode: "0A000" });
  const expanded = [
    "SELECT (SELECT phone FROM (SELECT p.* AS phone FROM products p) s LIMIT 1) FROM users LIMIT 2",
    "SELECT (SELECT phone FROM (SELECT (p).* AS phone FROM products p) s LIMIT 1) FROM users LIMIT 2",
    "SELECT count(*) FROM orders o, LATERAL (VALUES (o.*)) v(a,b,phone) NATURAL JOIN users",
    "WITH RECURSIVE t AS (SELECT 1 AS id UNION ALL SELECT id+1 FROM t WHERE id<3) CYCLE id SET phone TO '1' DEFAULT '0' USING path SELECT count(*) FROM t NATURAL JOIN users",
    "WITH RECURSIVE t AS (SELECT 1 AS id UNION ALL SELECT id+1 FROM t WHERE id<3) SEARCH DEPTH FIRST BY id SET seq SELECT (SELECT phone FROM t LIMIT 1) FROM users",
  ];
  it("covers the column dependencies PostgreSQL records for nested reads", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const db = new pg.Client(target);
    await db.connect();
    try {
      await db.query("BEGIN");
      for (const sql of [
        ...expanded,
        "SELECT p.* AS u FROM products p, users u ORDER BY u",
        "SELECT lower(phone) AS p, count(*) FROM users GROUP BY p",
        "SELECT 1 AS phone, count(*) FROM users GROUP BY phone",
        "SELECT id,total FROM orders WHERE user_id IN (SELECT id FROM users WHERE phone IS NOT NULL)",
        "SELECT (SELECT (SELECT u.phone FROM products LIMIT 1)) FROM users u",
        "SELECT (SELECT phone FROM products LIMIT 1) FROM users",
        "SELECT (SELECT id FROM products LIMIT 1) FROM users",
        "SELECT (SELECT u.id FROM products u LIMIT 1) FROM users u",
        "SELECT (SELECT public.users.email FROM products users LIMIT 1) FROM users",
        "SELECT a.x FROM (SELECT phone FROM users) a(x)",
        "SELECT b.* FROM (SELECT a.x AS y FROM (SELECT phone FROM users) a(x)) b",
        "SELECT v.x FROM users u CROSS JOIN LATERAL (VALUES (u.phone), (u.email)) v(x)",
        "SELECT o.x FROM users u, LATERAL (SELECT u.phone AS x FROM orders WHERE user_id=u.id) o",
        "SELECT 1 AS x FROM users u WHERE EXISTS (SELECT 1 FROM orders o JOIN products p ON p.id=o.id AND u.phone=p.sku)",
        "SELECT 1 AS x FROM users u WHERE EXISTS (SELECT 1 FROM orders WHERE user_id=u.id ORDER BY total)",
        "SELECT * FROM (SELECT id FROM users ORDER BY phone) s",
        "SELECT * FROM (SELECT count(*) FROM users HAVING max(phone) IS NOT NULL) s",
        "SELECT * FROM (SELECT row_number() OVER w FROM users WINDOW w AS (PARTITION BY phone ORDER BY email)) s",
        "SELECT * FROM (SELECT DISTINCT ON (phone) id FROM users) s",
        "SELECT * FROM (SELECT count(*) FILTER (WHERE phone IS NULL) FROM users) s",
        "WITH users AS (SELECT phone FROM users) SELECT phone FROM users",
        "WITH users AS (SELECT sku FROM products) SELECT email FROM public.users",
        "WITH users AS (SELECT sku FROM products) SELECT sku FROM users",
        "WITH a(x) AS (SELECT phone FROM users), b AS (SELECT x AS y FROM a) SELECT y FROM b",
        "WITH a AS (SELECT phone FROM users) SELECT (WITH a AS (SELECT sku FROM products) SELECT sku FROM a LIMIT 1) FROM a",
        "WITH RECURSIVE a(n) AS (SELECT id FROM users UNION ALL SELECT a.n+1 FROM a WHERE a.n<2) SELECT * FROM a",
        "WITH RECURSIVE a AS (SELECT x FROM b), b(x) AS (SELECT email FROM users) SELECT * FROM a",
        "SELECT id FROM users UNION SELECT user_id FROM orders INTERSECT SELECT id FROM products EXCEPT SELECT company_id FROM users",
        "SELECT id FROM users UNION ALL SELECT user_id FROM orders ORDER BY id",
        "(WITH u AS (SELECT phone FROM users) SELECT phone FROM u) UNION ALL SELECT sku FROM products",
        "VALUES ((SELECT max(phone) FROM users)), ((SELECT min(sku) FROM products))",
        "SELECT x FROM users AS u(a,b,c,x)",
        "SELECT j.phone FROM (users u JOIN products p ON u.id=p.id) j",
        "SELECT j.x FROM (users u JOIN products p USING(id)) j(k,b,c,x)",
        "SELECT j.id FROM users u JOIN products p USING(id) AS j",
        "SELECT id FROM users NATURAL JOIN products",
        "SELECT 1 AS x FROM users NATURAL JOIN orders",
        "SELECT 1 AS x FROM users a JOIN (products b JOIN orders c USING(id)) USING(id)",
        "SELECT 1 AS x FROM users u JOIN (SELECT user_id AS id FROM orders) o USING(id)",
        "SELECT u.* FROM users u",
        "SELECT * FROM (SELECT u.* FROM users u) s",
        "SELECT p.id FROM products p, LATERAL (SELECT p.sku FROM users) q",
        "SELECT * FROM (SELECT phone FROM users WHERE email IS NOT NULL) s",
        "SELECT u FROM users u",
        "SELECT (SELECT u) FROM users u",
        "SELECT u FROM users u, (VALUES (1)) v(u)",
        "SELECT (SELECT u FROM products u LIMIT 1) FROM users",
        "SELECT count(*) FROM users",
      ]) {
        await db.query(`CREATE TEMP VIEW observed AS ${sql}`);
        // Sub-ID zero can mean either a whole row or no column at all.
        const { rows } = await db.query(`
          SELECT DISTINCT n.nspname AS schema,c.relname AS "table",a.attname AS "column"
          FROM pg_rewrite w JOIN pg_depend d ON d.classid='pg_rewrite'::regclass
            AND d.objid=w.oid AND d.refclassid='pg_class'::regclass
          JOIN pg_class c ON c.oid=d.refobjid AND c.oid<>w.ev_class
          JOIN pg_namespace n ON n.oid=c.relnamespace
          LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=d.refobjsubid
          WHERE w.ev_class='pg_temp.observed'::regclass`);
        await db.query("DROP VIEW pg_temp.observed");
        const plan = postgresPermissions(sql);
        const columns = rows.filter((r) => r.column !== null);
        const marks = columns.map((r) => ({ ...r, property: "personal_data", value: true }));
        const { permissions } = nativeStructure(target, { plan, marks });
        if (expanded.includes(sql)) {
          expect(columns, sql).toContainEqual({
            schema: "public",
            table: "users",
            column: "phone",
          });
          expect(permissions, sql).toMatchObject({ unresolved: true, columns: [] });
          for (const column of columns)
            expect(permissions.hits, sql).toContainEqual({ ...column, property: "personal_data" });
          continue;
        }
        expect(permissions.unresolved, sql).toBe(false);
        for (const column of columns) {
          expect(permissions.columns, sql).toContainEqual(column);
          expect(permissions.hits, sql).toContainEqual({ ...column, property: "personal_data" });
        }
        if (sql === "SELECT (SELECT id FROM products LIMIT 1) FROM users") {
          expect(columns).toEqual([{ schema: "public", table: "products", column: "id" }]);
          expect(permissions.columns).toEqual(columns);
        }
        if (sql === "SELECT u FROM users u" || sql === "SELECT count(*) FROM users")
          expect(rows).toEqual([{ schema: "public", table: "users", column: null }]);
      }
    } finally {
      await db.query("ROLLBACK");
      await db.end();
    }
  }, 30000);
  it("shows possible marks even when binding stops and keeps those statements on hold", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const phone = { schema: "public", table: "users", column: "phone", property: "personal_data" };
    const check = (sql: string, marks: object[]) =>
      nativeStructure(target, { plan: postgresPermissions(sql), marks }).permissions;
    for (const sql of [
      `SELECT phone FROM ${target.database}.public.users`,
      "SELECT phone FROM users FOR UPDATE OF users",
      "SELECT phone FROM users FOR SHARE OF users",
      Array(34).fill("SELECT phone FROM users").join(" UNION ALL "),
      `${"SELECT (".repeat(9)}SELECT phone FROM users LIMIT 1${")".repeat(9)}`,
    ]) {
      expect(check(sql, [{ ...phone, value: true }]), sql).toEqual({
        unresolved: true,
        columns: [],
        hits: [phone],
      });
      expect(check(sql, []), sql).toEqual({ unresolved: true, columns: [], hits: [] });
    }
    // status is a whole source row, even though the INSERT target has a status column.
    expect(
      check("INSERT INTO orders(status) SELECT to_jsonb(status)::text FROM users status", [
        { ...phone, value: true },
      ]),
    ).toEqual({ unresolved: false, columns: [], hits: [phone] });
    const write =
      "UPDATE orders SET status='x' WHERE id IN (SELECT order_id FROM order_items) AND user_id IN (SELECT 1)";
    const status = { ...phone, table: "orders", column: "status" };
    expect(check(write, [{ ...status, value: true }])).toEqual({
      unresolved: true,
      columns: [],
      hits: [status],
    });
    expect(check(write, [])).toEqual({ unresolved: false, columns: [], hits: [] });
    expect(check(write.replace("order_items", "missing"), []).unresolved).toBe(true);
  });
  it("counts only used columns across wide partitions", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const db = new pg.Client(target);
    const schema = `wide_${crypto.randomUUID().replaceAll("-", "")}`;
    const fields = Array.from({ length: 89 }, (_, i) => `c${i + 1} int`).join(",");
    await db.connect();
    try {
      await db.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.events (id int,${fields}) PARTITION BY LIST(id);
        DO $partitions$ BEGIN FOR i IN 1..400 LOOP
          EXECUTE format('CREATE TABLE ${schema}.p%s PARTITION OF ${schema}.events FOR VALUES IN (%s)',i,i);
        END LOOP; END $partitions$`);
      const plan = postgresPermissions(`SELECT id,c1 FROM ${schema}.events WHERE c2>5`);
      const mark = { schema, table: "p400", column: "c2", property: "client_data" };
      const check = (marks: object[]) => nativeStructure(target, { plan, marks }).permissions;
      expect(check([])).toMatchObject({
        unresolved: false,
        hits: [],
        columns: expect.arrayContaining([{ schema, table: "events", column: "c2" }]),
      });
      expect(check([{ ...mark, value: true }])).toMatchObject({ unresolved: false, hits: [mark] });
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
  }, 30000);
  it("holds protected references before dispatch and honors independent column exceptions", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions, postgresRoutines } = await import(
      "../../service/src/postgres-input.ts"
    );
    expect(await loadPgParser()).toBe(true);
    const executor = native(target);
    const table = { schema: "public", table: "users", property: "always_ask", value: true };
    const phone = { ...table, column: "phone" };
    const auto = (sql: string, marks: object[] = [phone], runner = executor, routines = false) => {
      const request = {
        attemptId: crypto.randomUUID(),
        access: "read" as const,
        sql,
        deadline: Date.now() + 10000,
        timeoutMs: 5000,
        maxRows: 10,
        maxBytes: 1000,
        permissionCheck: { plan: postgresPermissions(sql), marks },
        ...(routines && { routineCheck: postgresRoutines(sql) }),
      };
      return runner.run(request);
    };
    const held = { ok: false, dispatched: false, kind: "permissions" };
    try {
      const personal = { ...phone, property: "personal_data" };
      for (const sql of [...expanded, "SELECT p.* AS u FROM products p, users u ORDER BY u"]) {
        expect(await auto(sql, [personal], executor, true), sql).toMatchObject({
          ...held,
          permissions: { hits: [{ table: "users", column: "phone", property: "personal_data" }] },
        });
      }
      for (const sql of [
        "SELECT count(*) FROM users NATURAL JOIN (SELECT * FROM products) p",
        "UPDATE orders SET status = (SELECT phone FROM users LIMIT 1) WHERE user_id IN (SELECT id FROM users)",
        "WITH gone AS (DELETE FROM users WHERE phone IS NULL RETURNING id) SELECT count(*) FROM gone",
        "WITH v AS (SELECT 1 AS id) INSERT INTO users(email,full_name) SELECT 'a','b' FROM v",
      ]) {
        const plan = postgresPermissions(sql);
        expect(nativeStructure(target, { plan, marks: [personal] }).permissions, sql).toMatchObject(
          {
            unresolved: true,
            columns: [],
            hits: [{ table: "users", column: "phone", property: "personal_data" }],
          },
        );
        expect(nativeStructure(target, { plan, marks: [] }).permissions, sql).toEqual({
          unresolved: false,
          columns: [],
          hits: [],
        });
      }
      expect(
        await auto("SELECT date_trunc('day', created_at) AS day, count(*) FROM users GROUP BY day"),
      ).toMatchObject({ ok: true });
      for (const sql of [
        "SELECT id FROM users WHERE phone IS NOT NULL",
        "SELECT u.id FROM public.users u JOIN users v ON u.phone=v.email",
        "SELECT id FROM users ORDER BY phone",
        "SELECT count(*) FROM users GROUP BY phone",
        "SELECT * FROM users",
        "SELECT u.* FROM users u",
        "SELECT u FROM users u",
        "SELECT (SELECT u) FROM users u",
        "SELECT row_to_json(u) FROM users u",
        "SELECT (SELECT x FROM (SELECT phone FROM users) q(x) LIMIT 1)",
        "SELECT u.id FROM users u JOIN users v USING(phone)",
        "SELECT id FROM users WHERE phone BETWEEN '0' AND '9'",
        "SELECT id FROM orders WHERE status NOT BETWEEN 'a' AND (SELECT phone FROM users LIMIT 1)",
        "SELECT id FROM orders WHERE status = (SELECT phone FROM users FETCH FIRST ROW ONLY)",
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
      expect(await auto("SELECT 1 UNION SELECT 2", [])).toMatchObject({ ok: true });
      expect(
        await auto("SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)"),
      ).toMatchObject({ ok: true });
      expect(
        await auto("SELECT id FROM users WHERE id IN (SELECT id FROM missing)", []),
      ).toMatchObject(held);
      expect(
        await auto("SELECT id FROM users WHERE id IN (SELECT id FROM users WHERE phone IS NULL)"),
      ).toMatchObject(held);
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
      // A login that can read the view but not the table behind it.
      const reader = `view_reader_${crypto.randomUUID().replaceAll("-", "")}`;
      const password = crypto.randomUUID();
      const admin = new pg.Client(target);
      await admin.connect();
      await admin.query(
        `CREATE ROLE ${reader} LOGIN PASSWORD '${password}' IN ROLE permission_view_reader`,
      );
      const limited = native({ ...target, user: reader, password });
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
        await admin.query(`DROP ROLE ${reader}`);
        await admin.end();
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
  it("runs the ordinary forms of a SELECT and holds the ones that wait", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions, postgresRoutines } = await import(
      "../../service/src/postgres-input.ts"
    );
    const { passes, waits } = await import("../../service/src/forms-fixture.ts");
    expect(await loadPgParser()).toBe(true);
    const executor = native(target);
    const auto = (sql: string) => {
      const request = {
        attemptId: crypto.randomUUID(),
        access: "read" as const,
        sql,
        deadline: Date.now() + 15000,
        timeoutMs: 5000,
        maxRows: 10,
        maxBytes: 100000,
        permissionCheck: { plan: postgresPermissions(sql), marks: [] },
        routineCheck: postgresRoutines(sql),
      };
      return executor.run(request);
    };
    try {
      for (const sql of passes) expect(await auto(sql), sql).toMatchObject({ ok: true });
      for (const [sql, kind] of waits)
        if (kind !== "input")
          expect(await auto(sql), sql).toMatchObject({ ok: false, dispatched: false, kind });
    } finally {
      await executor.close();
    }
  }, 20_000);
  it("allows incomplete column lookup only across known, unmarked relations", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const schema = "permission_fixtures";
    const mark = { schema, table: "child", column: "id", property: "client_data", value: true };
    const check = (from: string, marks: object[]) =>
      nativeStructure(target, {
        plan: postgresPermissions(
          `SELECT p.sku FROM (SELECT * FROM products) p JOIN ${from} USING(id)`,
        ),
        marks,
      }).permissions;
    const pass = { unresolved: false, hits: [], columns: [] };
    const hold = { unresolved: true, columns: [] };
    expect(check("users", [mark])).toEqual(pass);
    expect(
      check("users", [{ ...mark, schema: "public", table: "users", column: "phone" }]),
    ).toMatchObject(hold);
    expect(
      check("users", [{ ...mark, schema: "public", table: "users", column: null }]),
    ).toMatchObject(hold);
    expect(check(`${schema}.parent`, [mark])).toMatchObject(hold);
    expect(check(`${schema}.child`, [{ ...mark, table: "parent" }])).toMatchObject(hold);
    expect(
      check(`${schema}.visible`, [{ ...mark, schema: "public", table: "users", column: "email" }]),
    ).toMatchObject(hold);
    expect(check("absent", []).unresolved).toBe(true);
  });
  it("attributes a USING key only to its join operands", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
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
    expect(permissions.hits).toEqual([]);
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
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const resolve = (from: string, marks: object[] = []) =>
      nativeStructure(target, {
        plan: postgresPermissions(`SELECT a.id FROM ${from}`),
        marks,
      }).permissions;
    for (const from of [
      "users a JOIN products b USING(phone) CROSS JOIN users c",
      "products a JOIN users b USING(phone)",
      "(users a CROSS JOIN products b) JOIN users c USING(id)",
      "((users a JOIN products b USING(id, id)) CROSS JOIN users c) JOIN products d USING(id)",
    ]) {
      expect(resolve(from)).toMatchObject({ unresolved: false, columns: [] });
      expect(
        resolve(from, [
          {
            schema: "public",
            table: "users",
            column: "email",
            property: "client_data",
            value: true,
          },
        ]),
      ).toMatchObject({ unresolved: true, columns: [] });
    }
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
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions } = await import("../../service/src/postgres-input.ts");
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
  it("counts, streams and validates the permission catalog", () => {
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
  it("reports a writable primary through the health probe", () => {
    expect(nativeStructure(target, "health")).toEqual({ readOnly: false });
  });
  it("finds review columns in the original search path", () => {
    expect(nativeFacts(target, "products")).toMatchObject([
      { name: "products", columns: expect.arrayContaining(["id", "sku"]) },
    ]);
  });
  // An automatic job as the host builds it. It sends false for a statement whose calls the
  // parser cannot list.
  const automaticJobs = async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions, postgresRoutines, postgresVerdict } = await import(
      "../../service/src/postgres-input.ts"
    );
    expect(await loadPgParser()).toBe(true);
    const job = (sql: string) => ({
      attemptId: crypto.randomUUID(),
      access: "read" as const,
      sql,
      deadline: Date.now() + 10000,
      timeoutMs: 5000,
      maxRows: 10,
      maxBytes: 1000,
      routineCheck: postgresRoutines(sql) ?? false,
      permissionCheck: { plan: postgresPermissions(sql), marks: [] },
    });
    return { job, verdict: postgresVerdict };
  };
  // Each check has its own login, and the host runs at most 16 at once.
  const inBatches = async <T>(cases: T[], check: (entry: T) => Promise<void>) => {
    for (let i = 0; i < cases.length; i += 8) await Promise.all(cases.slice(i, i + 8).map(check));
  };
  const unsent = { ok: false, dispatched: false };
  const held = (name?: string) => ({ ...unsent, kind: "routines", ...(name && { name }) });
  it("holds unsafe built-ins and stable lookups with hidden arguments before dispatch", async () => {
    const { job, verdict } = await automaticJobs();
    const executor = native(target);
    const auto = (sql: string) => executor.run(job(sql));
    try {
      const calls = [
        ["SELECT pg_sleep(0)", "pg_sleep"],
        ["SELECT pg_terminate_backend(0)", "pg_terminate_backend"],
        ["SELECT pg_read_file('x')", "pg_read_file"],
        ["SELECT pg_relation_size('users')", "pg_relation_size"],
        ["SELECT generate_series(1, 2)", "generate_series"],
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
        ["SELECT t.ts_stat FROM lower('select 1') t", "ts_stat"],
        // Locks, notifications, settings, sessions and the server. The READ ONLY transaction
        // refuses none of them.
        ...[
          "pg_advisory_lock",
          "pg_advisory_lock_shared",
          "pg_advisory_unlock",
          "pg_advisory_unlock_shared",
          "pg_advisory_xact_lock",
          "pg_advisory_xact_lock_shared",
          "pg_try_advisory_lock",
          "pg_try_advisory_lock_shared",
          "pg_try_advisory_xact_lock",
          "pg_try_advisory_xact_lock_shared",
        ].map((name) => [`SELECT ${name}(1)`, name]),
        ["SELECT pg_advisory_unlock_all()", "pg_advisory_unlock_all"],
        ["SELECT pg_notify('probe', 'x')", "pg_notify"],
        ["SELECT set_config('statement_timeout', '0', false)", "set_config"],
        ["SELECT pg_cancel_backend(0)", "pg_cancel_backend"],
        ["SELECT pg_reload_conf()", "pg_reload_conf"],
        ["SELECT pg_rotate_logfile()", "pg_rotate_logfile"],
        ["SELECT pg_switch_wal()", "pg_switch_wal"],
        ["SELECT pg_create_restore_point('probe')", "pg_create_restore_point"],
        ["SELECT pg_promote(false)", "pg_promote"],
        [
          "SELECT pg_create_physical_replication_slot('probe')",
          "pg_create_physical_replication_slot",
        ],
        [
          "SELECT pg_create_logical_replication_slot('probe', 'test_decoding')",
          "pg_create_logical_replication_slot",
        ],
        ["SELECT pg_drop_replication_slot('probe')", "pg_drop_replication_slot"],
        ["SELECT pg_replication_slot_advance('probe', '0/1')", "pg_replication_slot_advance"],
        [
          "SELECT * FROM pg_logical_slot_get_changes('probe', NULL, NULL)",
          "pg_logical_slot_get_changes",
        ],
        // The same call wherever a read can hold an expression.
        ...[
          "WITH a AS (SELECT pg_try_advisory_lock(1) AS x) SELECT x FROM a",
          "SELECT (SELECT pg_try_advisory_lock(1))",
          "SELECT 1 WHERE EXISTS (SELECT pg_try_advisory_lock(1))",
          "SELECT CASE WHEN true THEN pg_try_advisory_lock(1) END",
          "SELECT CASE pg_try_advisory_lock(1) WHEN true THEN 1 END",
          "SELECT coalesce(NULL, pg_try_advisory_lock(1))",
          "SELECT id FROM users ORDER BY pg_try_advisory_lock(id)",
          "SELECT count(*) FROM users GROUP BY pg_try_advisory_lock(id)",
          "SELECT count(*) FROM users HAVING pg_try_advisory_lock(1)",
          "SELECT count(*) FILTER (WHERE pg_try_advisory_lock(1)) FROM users",
          "SELECT sum(id) OVER (ORDER BY pg_try_advisory_lock(id)) FROM users",
          "SELECT string_agg('a', ',' ORDER BY pg_try_advisory_lock(id)) FROM users",
          "SELECT id FROM users LIMIT pg_try_advisory_lock(1)::int",
          "SELECT DISTINCT ON (pg_try_advisory_lock(id)) id FROM users",
          "SELECT u.id FROM users u, LATERAL (SELECT pg_try_advisory_lock(u.id)) l",
          "SELECT u.id FROM users u, LATERAL pg_try_advisory_lock(u.id) l",
          "SELECT u.id FROM users u JOIN orders o ON pg_try_advisory_lock(u.id)",
          "SELECT 1 UNION ALL SELECT pg_try_advisory_lock(1)::int",
          "VALUES (pg_try_advisory_lock(1))",
          "SELECT (ARRAY[1])[pg_try_advisory_lock(1)::int]",
          "SELECT id FROM users WHERE id BETWEEN 0 AND pg_try_advisory_lock(1)::int",
          "SELECT make_interval(days => pg_try_advisory_lock(1)::int)",
          "SELECT concat(VARIADIC ARRAY[pg_try_advisory_lock(id)::text]) FROM users",
          // Every spelling of its name, and field notation.
          'SELECT "pg_try_advisory_lock"(1)',
          "SELECT PG_TRY_ADVISORY_LOCK /* x */ (1)",
          'SELECT "pg_catalog".pg_try_advisory_lock(1)',
          'SELECT U&"pg_try_\\0061dvisory_lock"(1)',
          "SELECT (1).pg_try_advisory_lock",
          "SELECT (t.x).pg_try_advisory_lock FROM (SELECT 1::bigint AS x) t",
          "SELECT t.pg_try_advisory_lock FROM abs(1::bigint) t",
        ].map((sql) => [sql, "pg_try_advisory_lock"]),
        // The catalog cannot distinguish a lookup by a hidden name from formatting a constant.
        ["SELECT current_setting('TimeZone') AS tz", "current_setting"],
        ["SELECT lower(current_setting('TimeZone'::text))", "current_setting"],
        ["SELECT pg_tablespace_location(24576)", "pg_tablespace_location"],
        ["SELECT pg_get_indexdef('users_pkey'::regclass)", "pg_get_indexdef"],
        ["SELECT concat('a', 'b')", "concat"],
        // Documented false holds: a restricted overload with the same count, or session state.
        ["SELECT age(now())", "age"],
        ["SELECT id FROM users ORDER BY random() LIMIT 1", "random"],
        ["SELECT current_schema()", "current_schema"],
        ["SELECT pg_backend_pid()", "pg_backend_pid"],
        ["SELECT pg_get_viewdef('permission_fixtures.visible')", "pg_get_viewdef"],
      ];
      await inBatches(calls, async ([sql, name]) => {
        expect(verdict(sql), sql).toBe("read");
        expect(await auto(sql), sql).toMatchObject(held(name));
      });
      for (const sql of [
        "SELECT age(now(), now() - interval '1 day')",
        "SELECT ts_rewrite('a'::tsquery, 'a'::tsquery, 'b'::tsquery)",
        "SELECT count(1), sum(1), count(*) FROM users",
        "SELECT make_interval(days => 1), to_char(now(), 'YYYY'), now()",
        "SELECT 1 WHERE to_date('2024', 'YYYY') IS NOT NULL",
        "SELECT count(*)::int + int4('1'), row_number() OVER (), now() FROM users",
        "SELECT lower(email), now() FROM users LIMIT 1",
        // Field notation passes one row value, which no routine Auto mode holds accepts.
        "SELECT t.age, t.random FROM (SELECT 1 AS age, 2 AS random) t",
      ])
        expect(await auto(sql), sql).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
  }, 20_000);
  it("holds every statement that is not a plain query before dispatch, whatever its class", async () => {
    const { job, verdict } = await automaticJobs();
    const executor = native(target);
    try {
      // The service runs nothing but a read in Auto mode, so the class already stops these. A
      // READ ONLY transaction accepts most of them, LOCK TABLE in every mode included.
      const changes = [
        ...[
          "ACCESS SHARE",
          "ROW SHARE",
          "ROW EXCLUSIVE",
          "SHARE UPDATE EXCLUSIVE",
          "SHARE",
          "SHARE ROW EXCLUSIVE",
          "EXCLUSIVE",
          "ACCESS EXCLUSIVE",
        ].map((mode) => `LOCK TABLE users IN ${mode} MODE`),
        "LOCK users NOWAIT",
        "NOTIFY probe, 'x'",
        "LISTEN probe",
        "UNLISTEN *",
        "SET statement_timeout = 0",
        "SET LOCAL statement_timeout = 0",
        "SET TRANSACTION READ WRITE",
        "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
        "RESET statement_timeout",
        "RESET ALL",
        "SET ROLE permission_view_reader",
        "RESET ROLE",
        "SET SESSION AUTHORIZATION permission_view_reader",
        "DISCARD ALL",
        "DISCARD PLANS",
        "CALL absent()",
        "DO $$ BEGIN PERFORM pg_advisory_lock(1); END $$",
        "PREPARE probe AS SELECT pg_advisory_lock(1)",
        "EXECUTE probe",
        "DEALLOCATE ALL",
        "DECLARE probe CURSOR FOR SELECT pg_advisory_lock(1)",
        "FETCH ALL FROM gatekeeper_read",
        "CLOSE ALL",
        "COMMIT",
        "ANALYZE users",
        "REINDEX TABLE users",
        "CLUSTER users USING users_pkey",
        "CHECKPOINT",
        "LOAD 'auto_explain'",
        "COPY (SELECT 1) TO PROGRAM 'cat'",
        "EXPLAIN ANALYZE EXECUTE probe",
        "EXPLAIN ANALYZE DECLARE probe CURSOR FOR SELECT pg_advisory_lock(1)",
        "EXPLAIN ANALYZE SELECT id FROM users FOR UPDATE",
      ];
      // Reads by class. Only the native checks stop them.
      const reads = [
        "EXPLAIN ANALYZE SELECT pg_advisory_lock(1)",
        "EXPLAIN (ANALYZE, TIMING off) SELECT pg_notify('probe', 'x')",
        "EXPLAIN SELECT pg_advisory_lock(1)",
        "EXPLAIN EXECUTE probe",
        "SHOW ALL",
        "SELECT id FROM users TABLESAMPLE system (pg_try_advisory_lock(1)::int)",
        "SELECT gatekeeper_test.pg_catalog.pg_advisory_lock(1)",
      ];
      for (const sql of changes) expect(verdict(sql), sql).not.toBe("read");
      for (const sql of reads) expect(verdict(sql), sql).toBe("read");
      await inBatches([...changes, ...reads], async (sql) => {
        // Neither check can read the statement, and each one alone holds it. In the app the
        // permission check answers first.
        expect(await executor.run(job(sql)), sql).toMatchObject({ ...unsent, kind: "permissions" });
        const { permissionCheck, ...routines } = job(sql);
        expect(permissionCheck.plan, sql).toBeNull();
        expect(await executor.run(routines), sql).toMatchObject(held());
      });
    } finally {
      await executor.close();
    }
  }, 20_000);
  it("holds what was added to the database before dispatch, however it is called", async () => {
    const { job, verdict } = await automaticJobs();
    const name = `holds_${crypto.randomUUID().replaceAll("-", "")}`;
    const password = crypto.randomUUID();
    const admin = new pg.Client(target);
    await admin.connect();
    // Its own login, so that no other suite sees this search path.
    const executor = native({ ...target, user: name, password });
    try {
      // The functions created here declare themselves harmless, so only their origin holds them.
      await admin.query(`
        CREATE SCHEMA ${name};
        CREATE ROLE ${name} LOGIN PASSWORD '${password}';
        GRANT USAGE ON SCHEMA ${name} TO ${name};
        ALTER ROLE ${name} SET search_path = ${name}, pg_catalog, public;
        SET search_path = ${name}, pg_catalog, public;
        CREATE SCHEMA IF NOT EXISTS routine_ext;
        CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA routine_ext;
        CREATE FUNCTION takes(int, int) RETURNS boolean IMMUTABLE PARALLEL SAFE LANGUAGE plpgsql
          AS 'BEGIN RETURN pg_try_advisory_lock($1, $2); END';
        CREATE FUNCTION defaulted(boolean DEFAULT pg_try_advisory_lock(7)) RETURNS boolean
          IMMUTABLE PARALLEL SAFE LANGUAGE sql AS 'SELECT $1';
        CREATE FUNCTION upper(text) RETURNS text IMMUTABLE PARALLEL SAFE LANGUAGE sql AS 'SELECT $1';
        CREATE FUNCTION of_row(users) RETURNS boolean IMMUTABLE PARALLEL SAFE LANGUAGE sql
          AS 'SELECT takes(1, 2)';
        CREATE OPERATOR ### (FUNCTION = takes, LEFTARG = int, RIGHTARG = int);
        CREATE DOMAIN guarded AS int CHECK (takes(VALUE, 1));
        CREATE TYPE tag AS (taken boolean);
        CREATE FUNCTION tagged(int) RETURNS tag IMMUTABLE PARALLEL SAFE LANGUAGE sql
          AS 'SELECT ROW(takes($1, 1))::tag';
        CREATE CAST (int AS tag) WITH FUNCTION tagged(int);
      `);
      const cases: [sql: string, routine?: string][] = [
        // These open a connection of their own. The test never runs them.
        [`SELECT routine_ext.dblink_connect('dbname=elsewhere')`, "routine_ext.dblink_connect"],
        [
          `SELECT * FROM routine_ext.dblink('dbname=elsewhere', 'SELECT 1') AS t(i int)`,
          "routine_ext.dblink",
        ],
        [`SELECT ${name}.takes(1, 2)`, `${name}.takes`],
        ["SELECT takes(1, 2)", `${name}.takes`],
        ["SELECT defaulted()", `${name}.defaulted`],
        // PostgreSQL takes this one before its own upper.
        ["SELECT upper('a')", `${name}.upper`],
        ["SELECT of_row(u) FROM users u", `${name}.of_row`],
        ["SELECT u.of_row FROM users u", `${name}.of_row`],
        ["SELECT (u).of_row FROM users u", `${name}.of_row`],
        ["SELECT 1 ### 2"],
        [`SELECT 1 OPERATOR(${name}.###) 2`],
        ["SELECT 1 WHERE 1 ### ANY (ARRAY[1])"],
        ["SELECT 1 WHERE 1 ### ALL (SELECT 1)"],
        ["SELECT '1'::guarded"],
        ["SELECT CAST(1 AS guarded)"],
        ["SELECT guarded '1'"],
        ["SELECT '{1}'::guarded[]"],
        [`SELECT t.a FROM (VALUES ('{"a":1}'::json)) x(j), json_to_record(x.j) AS t(a guarded)`],
        ["SELECT 1::tag"],
      ];
      // A hold without a name does not say what caused it. PostgreSQL runs each of these as
      // written, so an unknown name is not the reason.
      for (const [sql, routine] of cases) if (!routine) await admin.query(sql);
      await inBatches(cases, async ([sql, routine]) => {
        expect(verdict(sql), sql).toBe("read");
        const request = job(sql);
        // The parser listed the calls, so the catalog decides.
        expect(request.routineCheck, sql).toBeInstanceOf(Array);
        expect(await executor.run(request), sql).toMatchObject({
          ...held(routine),
          ...(routine && { custom: true }),
        });
      });
      expect(await executor.run(job("SELECT pg_catalog.upper('a')"))).toMatchObject({
        ok: true,
        rows: [["A"]],
      });
    } finally {
      await executor.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${name} CASCADE; DROP ROLE IF EXISTS ${name}`);
      await admin.end();
    }
  }, 20_000);
  it("holds a read through a view, but not one of a materialized view", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions, postgresRoutines } = await import(
      "../../service/src/postgres-input.ts"
    );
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
        permissionCheck: { plan: postgresPermissions(sql), marks: [] },
      };
      return executor.run(request);
    };
    const held = {
      ok: false,
      dispatched: false,
      kind: "views",
      name: "permission_fixtures.visible",
    };
    try {
      const view = await auto("SELECT id FROM permission_fixtures.visible");
      expect(view).toMatchObject(held);
      // A view hold is not a permission hit: Remember mode counts nothing.
      expect(view).not.toHaveProperty("permissions");
      expect(
        await auto("SELECT u.email FROM users u JOIN permission_fixtures.visible v ON v.id = u.id"),
      ).toMatchObject(held);
      expect(await auto("SELECT id FROM permission_fixtures.snapshot")).toMatchObject({ ok: true });
      expect(await auto("SELECT id FROM users")).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
  });
  it("reads only data stored in this database, whatever name leads to the rest", async () => {
    const { job, verdict } = await automaticJobs();
    const name = `stored_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Client(target);
    await admin.connect();
    const executor = native(target);
    try {
      // The other server is this one, through its own socket.
      await admin.query(`
        CREATE SCHEMA IF NOT EXISTS routine_ext;
        CREATE EXTENSION IF NOT EXISTS postgres_fdw WITH SCHEMA routine_ext;
        CREATE EXTENSION IF NOT EXISTS file_fdw WITH SCHEMA routine_ext;
        CREATE SCHEMA ${name};
        SET search_path = ${name}, public;
        CREATE SERVER ${name} FOREIGN DATA WRAPPER postgres_fdw
          OPTIONS (dbname 'gatekeeper_test');
        CREATE USER MAPPING FOR CURRENT_USER SERVER ${name} OPTIONS (user 'gatekeeper_test');
        CREATE SERVER ${name}_files FOREIGN DATA WRAPPER file_fdw;
        CREATE FOREIGN TABLE remote (id int)
          SERVER ${name} OPTIONS (schema_name 'public', table_name 'users');
        CREATE FOREIGN TABLE output (id int) SERVER ${name}_files OPTIONS (program 'echo 1');
        CREATE TABLE parts (id int) PARTITION BY LIST (id);
        CREATE TABLE part_local PARTITION OF parts FOR VALUES IN (0);
        CREATE TABLE part_nested PARTITION OF parts DEFAULT PARTITION BY LIST (id);
        CREATE FOREIGN TABLE part_remote PARTITION OF part_nested DEFAULT
          SERVER ${name} OPTIONS (schema_name 'public', table_name 'users');
        CREATE TABLE tree (id int);
        CREATE FOREIGN TABLE branch () INHERITS (tree)
          SERVER ${name}_files OPTIONS (program 'echo 1');
        CREATE TABLE leaf () INHERITS (output);
        CREATE MATERIALIZED VIEW copied AS SELECT id FROM remote;
      `);
      const outside: [relation: string, found: string][] = [
        ["remote", "remote"],
        ["output", "output"],
        ["parts", "part_remote"],
        ["part_nested", "part_remote"],
        ["tree", "branch"],
      ];
      const reads = outside.flatMap(([relation, found]) =>
        [
          `SELECT id FROM ${name}.${relation}`,
          `SELECT id FROM ONLY ${name}.${relation}`,
          `SELECT u.email FROM users u WHERE EXISTS (SELECT FROM ${name}.${relation} r WHERE r.id = u.id)`,
        ].map((sql) => [sql, found]),
      );
      await inBatches(reads, async ([sql, found]) => {
        expect(verdict(sql), sql).toBe("read");
        const request = job(sql);
        expect(await executor.run(request), sql).toMatchObject({
          ...unsent,
          kind: "foreign",
          name: `${name}.${found}`,
        });
        // The same read runs once a person approves it, so nothing but this check held it.
        const { routineCheck, permissionCheck, ...approved } = request;
        expect(
          await executor.run({ ...approved, attemptId: crypto.randomUUID() }),
          sql,
        ).toMatchObject({ ok: true });
      });
      // Ancestors do not count, nor what a materialized view was built from.
      for (const relation of [
        `${name}.part_local`,
        `${name}.leaf`,
        `${name}.copied`,
        "users",
        "permission_fixtures.parent",
        "pg_class",
      ])
        expect(await executor.run(job(`SELECT count(*) FROM ${relation}`)), relation).toMatchObject(
          { ok: true },
        );
      expect(await executor.run(job("SELECT last_value FROM users_id_seq"))).toMatchObject({
        ok: true,
      });
      // Neither a view nor a foreign table: an index, which PostgreSQL would refuse to read.
      expect(await executor.run(job("SELECT id FROM users_pkey"))).toMatchObject({
        ...unsent,
        kind: "relations",
        name: "public.users_pkey",
      });
    } finally {
      await executor.close();
      await admin.query(`
        DROP SCHEMA IF EXISTS ${name} CASCADE;
        DROP SERVER IF EXISTS ${name}, ${name}_files CASCADE;
      `);
      await admin.end();
    }
  }, 20_000);
}

// A server version that marks one of these SQL-text or relation-name
// executors parallel safe must fail here.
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

  it("keeps every overload that locks, signals or controls the server out of Auto mode", async () => {
    const routines = [
      "lo_export",
      "lo_import",
      "lo_unlink",
      "pg_advisory_lock",
      "pg_advisory_lock_shared",
      "pg_advisory_unlock",
      "pg_advisory_unlock_all",
      "pg_advisory_unlock_shared",
      "pg_advisory_xact_lock",
      "pg_advisory_xact_lock_shared",
      "pg_backup_start",
      "pg_backup_stop",
      "pg_cancel_backend",
      "pg_copy_logical_replication_slot",
      "pg_copy_physical_replication_slot",
      "pg_create_logical_replication_slot",
      "pg_create_physical_replication_slot",
      "pg_create_restore_point",
      "pg_drop_replication_slot",
      "pg_export_snapshot",
      "pg_log_backend_memory_contexts",
      "pg_log_standby_snapshot",
      "pg_logical_emit_message",
      "pg_logical_slot_get_binary_changes",
      "pg_logical_slot_get_changes",
      "pg_logical_slot_peek_binary_changes",
      "pg_logical_slot_peek_changes",
      "pg_notify",
      "pg_promote",
      "pg_reload_conf",
      "pg_replication_slot_advance",
      "pg_rotate_logfile",
      "pg_stat_reset",
      "pg_switch_wal",
      "pg_terminate_backend",
      "pg_try_advisory_lock",
      "pg_try_advisory_lock_shared",
      "pg_try_advisory_xact_lock",
      "pg_try_advisory_xact_lock_shared",
      "pg_wal_replay_pause",
      "pg_wal_replay_resume",
      "set_config",
    ];
    const result = await executor!.run({
      attemptId: `controls-${Date.now()}`,
      sql: `SELECT p.proname FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname IN ('${routines.join("','")}')
        GROUP BY 1 HAVING bool_and(p.proparallel <> 's' OR p.provolatile = 'v' OR p.proretset)`,
      access: "read",
      deadline: Date.now() + 60_000,
      timeoutMs: 10_000,
      maxRows: 100,
      maxBytes: 100_000,
    });
    expect(result).toMatchObject({ ok: true });
    expect((result as { rows: string[][] }).rows.flat().sort()).toEqual(routines);
  });

  it("keeps a row value out of every built-in Auto mode holds", async () => {
    // The check lets field notation (row.name) through on this fact.
    expect(
      await executor!.run({
        attemptId: `row-argument-${Date.now()}`,
        sql: `SELECT p.oid::regprocedure::text FROM pg_catalog.pg_proc p
          WHERE p.pronamespace = 'pg_catalog'::regnamespace
            AND (p.proparallel <> 's' OR p.provolatile = 'v' OR p.proretset)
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
