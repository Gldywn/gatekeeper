import pg from "pg";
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
  it("holds the row values PostgreSQL keeps in its own tables, with or without a mark", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresPermissions, postgresRoutines } = await import(
      "../../service/src/postgres-input.ts"
    );
    expect(await loadPgParser()).toBe(true);
    const email = { schema: "public", table: "users", column: "email", property: "personal_data" };
    const check = (sql: string, marks: object[] = []) =>
      nativeStructure(target, { plan: postgresPermissions(sql), marks }).permissions;
    const unresolved = (sql: string) => check(sql).unresolved;
    const db = new pg.Client(target);
    const executor = native(target);
    await db.connect();
    try {
      const { rows } =
        await db.query(`SELECT c.relname AS name, c.reltoastrelid::regclass::text AS toast,
          array_agg(a.attname::text) AS columns
        FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0
        WHERE c.relnamespace='pg_catalog'::regnamespace AND c.relkind='r' GROUP BY c.oid`);
      const all = rows.filter((r) => unresolved(`SELECT * FROM ${r.name}`)).map((r) => r.name);
      // PostgreSQL 16. A new name here is a table PostgreSQL does not open to every login.
      expect(all.sort()).toEqual([
        "pg_attribute",
        "pg_authid",
        "pg_largeobject",
        "pg_statistic",
        "pg_statistic_ext_data",
        "pg_subscription",
        "pg_user_mapping",
      ]);
      // A table open to every login waits only for the column that holds such a value.
      for (const [name, held] of [
        ["pg_attribute", "attmissingval"],
        ["pg_subscription", "subconninfo"],
      ]) {
        const columns: string[] = rows.find((r) => r.name === name).columns;
        expect(columns).toContain(held);
        expect(unresolved(`SELECT ${columns.filter((c) => c !== held)} FROM ${name}`)).toBe(false);
        expect(unresolved(`SELECT ${held} FROM ${name}`)).toBe(true);
      }
      expect(unresolved(`SELECT chunk_data FROM ${rows.find((r) => r.toast !== "-").toast}`)).toBe(
        true,
      );
      for (const sql of [
        "SELECT s FROM pg_statistic s",
        "SELECT 1 AS x FROM pg_statistic WHERE stavalues1 IS NOT NULL",
        "WITH s AS (SELECT stavalues1 AS x FROM pg_statistic) SELECT x FROM s",
        "SELECT sku FROM products WHERE EXISTS (SELECT stavalues1 FROM pg_statistic)",
      ])
        expect(unresolved(sql), sql).toBe(true);
      // A star hides the names it brings, so no column can be tied to its table.
      const uncertain = async (table: string, key: string) => {
        const sql = `SELECT sku FROM (SELECT p.*, 1::oid AS ${key} FROM products p) q JOIN ${table} USING(${key}) LIMIT 1`;
        await db.query(sql);
        return unresolved(sql);
      };
      expect(await uncertain("pg_attribute", "attrelid")).toBe(true);
      expect(await uncertain("pg_class", "oid")).toBe(false);
      // A saved mark neither replaces this hold nor extends it to other catalog reads.
      const marks = [{ ...email, value: true }];
      expect(
        check("SELECT u.email, a.attmissingval FROM users u CROSS JOIN pg_attribute a", marks),
      ).toEqual({ unresolved: true, hits: [email], columns: [] });
      expect(check("SELECT attname FROM pg_attribute", marks)).toEqual({
        unresolved: false,
        hits: [],
        columns: [],
      });
      const auto = (sql: string) => {
        const request = {
          attemptId: crypto.randomUUID(),
          access: "read" as const,
          sql,
          deadline: Date.now() + 10000,
          timeoutMs: 5000,
          maxRows: 10,
          maxBytes: 100000,
          permissionCheck: { plan: postgresPermissions(sql), marks: [] },
          routineCheck: postgresRoutines(sql),
        };
        return executor.run(request);
      };
      const held = { ok: false, dispatched: false, kind: "permissions" };
      expect(await auto("SELECT stavalues1 FROM pg_statistic")).toMatchObject(held);
      // An ordinary grant does not change what the table holds.
      await db.query("GRANT SELECT ON pg_statistic TO PUBLIC");
      try {
        expect(await auto("SELECT stanumbers1 FROM pg_statistic")).toMatchObject(held);
      } finally {
        await db.query("REVOKE SELECT ON pg_statistic FROM PUBLIC");
      }
      for (const sql of [
        "SELECT relname, relkind, reltuples::bigint, relpages FROM pg_class ORDER BY reltuples DESC",
        "SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull FROM pg_attribute a WHERE a.attrelid = 'users'::regclass AND a.attnum > 0 AND NOT a.attisdropped",
        "SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum",
        "SELECT conname, contype, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'users'::regclass",
        "SELECT i.relname, x.indisunique, pg_get_indexdef(x.indexrelid) FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid",
        "SELECT c.relname, pg_get_expr(c.relpartbound, c.oid) FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid",
        "SELECT n.nspname, t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace",
        "SELECT feature_name FROM information_schema.sql_features",
      ])
        expect(await auto(sql), sql).toMatchObject({ ok: true });
    } finally {
      await executor.close();
      await db.end();
    }
  }, 30000);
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
  it("holds restricted, volatile and set-returning built-ins before dispatch", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresRoutines } = await import("../../service/src/postgres-input.ts");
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
      name,
    });
    try {
      for (const [sql, name] of [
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
        "SELECT pg_get_indexdef('users_pkey'::regclass)",
        "SELECT count(*)::int + int4('1'), row_number() OVER (), now() FROM users",
        "SELECT lower(email), now() FROM users LIMIT 1",
        // Field notation passes one row value, which no routine Auto mode holds accepts.
        "SELECT t.age, t.random FROM (SELECT 1 AS age, 2 AS random) t",
      ])
        expect(await auto(sql), sql).toMatchObject({ ok: true });
    } finally {
      await executor.close();
    }
  });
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
