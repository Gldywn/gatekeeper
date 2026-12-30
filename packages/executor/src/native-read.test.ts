import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunOutcome, RunRequest } from "./contract.ts";
import {
  backend,
  type FakeOptions,
  makeCertificates,
  rowsReply,
  startFake,
  statementLimit,
} from "./fake-peer.ts";
import { native, nativeFacts, nativeStructure } from "./native-adapter.ts";
import { createPgExecutor } from "./pg.ts";

const target = (port: number) => ({
  host: "127.0.0.1",
  port,
  user: "reader",
  database: "ledger",
  tls: { mode: "disable" as const },
  password: randomUUID(),
  connectTimeoutMs: 5000,
});
const request = (changes: Partial<RunRequest> = {}): RunRequest => ({
  attemptId: randomUUID(),
  sql: "  select 'é'  -- comment\n",
  access: "read",
  timeoutMs: 1000,
  deadline: Date.now() + 10000,
  maxRows: 10,
  maxBytes: 1000,
  ...changes,
});
async function run(port: number, req: RunRequest, lease?: number): Promise<RunOutcome> {
  const executor = native(target(port), lease);
  try {
    return await executor.run(req);
  } finally {
    await executor.close();
  }
}
const guard = "DECLARE gatekeeper_read CURSOR WITH HOLD FOR SELECT 1";
function peer(options: FakeOptions, rejectGuard = false) {
  return startFake({
    onSimple(sql, reply) {
      if (rejectGuard && sql === guard)
        return reply.send(backend.error("0A000", "unsupported"), backend.ready("E"));
      reply.send(
        backend.commandComplete(sql.split(" ")[0]!),
        backend.ready(sql === "ROLLBACK" ? "I" : "T"),
      );
    },
    ...options,
  });
}
const disposable = Number(process.env.GATEKEEPER_DISPOSABLE_PG_PORT);
describe.runIf(!!disposable)("disposable PostgreSQL", () => {
  const config = { ...target(disposable), user: "gatekeeper_test", database: "gatekeeper_test" };
  const schema = `read_${randomUUID().replaceAll("-", "")}`;
  const table = `${schema}.items`;
  let observer: pg.Client;
  let executor: ReturnType<typeof native>;
  beforeAll(async () => {
    expect(
      Number.isInteger(disposable) &&
        disposable >= 10240 &&
        disposable <= 65535 &&
        disposable !== 54329,
    ).toBe(true);
    observer = new pg.Client({
      connectionString: `postgres://gatekeeper_test@127.0.0.1:${disposable}/gatekeeper_test`,
      connectionTimeoutMillis: 3000,
    });
    await observer.connect();
    await observer.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${table} (id serial PRIMARY KEY, price int);
      INSERT INTO ${table} (price) VALUES (10), (20);
      CREATE FUNCTION ${schema}.change() RETURNS void LANGUAGE sql AS
        $$ UPDATE ${table} SET price = 0 $$;
      CREATE PROCEDURE ${schema}.remove() LANGUAGE sql AS
        $$ DELETE FROM ${table} $$;
    `);
    executor = native(config);
  });
  afterAll(async () => {
    await executor?.close();
    await observer?.end();
  });

  it("reports a writable primary through the health probe", () => {
    expect(nativeStructure(config, "health")).toEqual({ readOnly: false });
  });

  it("only exposes readable catalog endpoints, with complete keys in constraint order", async () => {
    const second = `${schema}_other`;
    const user = `${schema}_reader`;
    await observer.query(`
      CREATE ROLE ${user} LOGIN;
      CREATE SCHEMA ${second};
      CREATE TABLE ${second}.items (tenant_id int, id int, PRIMARY KEY (tenant_id,id));
      CREATE TABLE ${second}.hidden (secret int PRIMARY KEY);
      CREATE TABLE ${second}.masked (visible int, restricted int, PRIMARY KEY (visible, restricted));
      CREATE TABLE ${schema}.orders (
        id int, dropped int, tenant_id int, hidden_id int, extra int,
        labels text[], details ${second}.hidden[],
        PRIMARY KEY (tenant_id,id),
        FOREIGN KEY (id,tenant_id) REFERENCES ${second}.items(id,tenant_id),
        FOREIGN KEY (hidden_id) REFERENCES ${second}.hidden(secret),
        FOREIGN KEY (id,tenant_id) REFERENCES ${second}.masked(visible,restricted),
        FOREIGN KEY (id,extra) REFERENCES ${second}.items(id,tenant_id)
      );
      ALTER TABLE ${schema}.orders DROP COLUMN dropped;
      CREATE TABLE ${second}.private_source (ref int REFERENCES ${table}(id));
      GRANT USAGE ON SCHEMA ${schema}, ${second} TO ${user};
      GRANT SELECT ON ${table}, ${second}.items TO ${user};
      GRANT SELECT (visible) ON ${second}.masked TO ${user};
      GRANT SELECT (id,tenant_id,hidden_id,labels,details) ON ${schema}.orders TO ${user};
    `);
    const rows = nativeStructure({ ...config, user }, { catalog: { schema: true } }) as {
      schema: string;
      table: string;
      columns: [string, string | null][];
      partial: boolean;
      primaryKey: number[];
      foreignKeys: unknown[];
    }[];
    const index = (s: string, t: string) => rows.findIndex((r) => r.schema === s && r.table === t);
    expect(index(second, "hidden")).toBe(-1);
    expect(index(second, "private_source")).toBe(-1);
    expect(rows[index(second, "masked")]).toMatchObject({
      partial: true,
      primaryKey: [],
      columns: [["visible", "integer"]],
    });
    expect(rows[index(schema, "items")]).toMatchObject({ partial: true, primaryKey: [0] });
    const target = index(second, "items");
    expect(rows[target]).toMatchObject({ partial: true, primaryKey: [0, 1] });
    expect(rows[index(schema, "orders")]).toMatchObject({
      partial: true,
      primaryKey: [1, 0],
      columns: [
        ["id", "integer"],
        ["tenant_id", "integer"],
        ["hidden_id", "integer"],
        ["labels", "text[]"],
        ["details", null],
      ],
      foreignKeys: [
        {
          target,
          pairs: [
            [0, 1],
            [1, 0],
          ],
        },
      ],
    });
  });

  const state = async () =>
    (
      await observer.query(`
      SELECT (SELECT json_agg(i ORDER BY id) FROM ${table} i) AS items,
             (SELECT last_value FROM ${table}_id_seq) AS sequence,
             to_regclass('${schema}.extra') AS extra,
             (SELECT count(*) FROM pg_prepared_xacts WHERE gid = '${schema}') AS prepared
    `)
    ).rows;
  const read = (sql: string) => executor.run(request({ sql }));
  it.each([
    [`INSERT INTO ${table} (price) VALUES (30)`, "25006"],
    [`UPDATE ${table} SET price = 0`, "25006"],
    [`DELETE FROM ${table}`, "25006"],
    [
      `MERGE INTO ${table} USING (VALUES (1)) v(id) ON items.id = v.id WHEN MATCHED THEN DELETE`,
      "25006",
    ],
    [`WITH gone AS (DELETE FROM ${table} RETURNING *) SELECT * FROM gone`, "25006"],
    [`SELECT * FROM ${table} FOR UPDATE`, "25006"],
    [`CREATE TABLE ${schema}.extra (i int)`, "25006"],
    [`ALTER TABLE ${table} ADD COLUMN extra int`, "25006"],
    [`DROP TABLE ${table}`, "25006"],
    [`TRUNCATE ${table}`, "25006"],
    [`SELECT nextval('${table}_id_seq')`, "25006"],
    [`SELECT ${schema}.change()`, "25006"],
    [`DO $$ BEGIN DELETE FROM ${table}; END $$`, "25006"],
    [`CALL ${schema}.remove()`, "25006"],
    ["SET TRANSACTION READ WRITE", "25001"],
    [`VACUUM ${table}`, "25001"],
    ["ALTER SYSTEM RESET application_name", "25001"],
    [`PREPARE TRANSACTION '${schema}'`, "0A000"],
    ["SELECT 1; SELECT 2", "42601"],
  ])("rejects a misclassified read (%s)", async (sql, code) => {
    const before = await state();
    const result = await read(sql);
    expect(await state()).toEqual(before);
    expect(result).toMatchObject({ ok: false, kind: "database", dispatched: true, code });
  });
  it("returns a long read with Never after the dispatch deadline", async () => {
    const outcome = await executor.run(
      request({
        sql: "SELECT current_setting('statement_timeout'), pg_sleep(125), 42",
        timeoutMs: 0,
      }),
    );
    expect(outcome).toMatchObject({ ok: true, rows: [["0", "", "42"]] });
  }, 145_000);

  it("applies both timeouts in a read-only transaction", async () => {
    expect(
      await read(`SELECT current_setting('transaction_read_only'),
      current_setting('statement_timeout'), current_setting('idle_in_transaction_session_timeout')`),
    ).toMatchObject({ ok: true, rows: [["on", "1s", "5s"]] });
    expect(
      await executor.run(request({ sql: "SELECT pg_sleep(10)", timeoutMs: 200 })),
    ).toMatchObject({ ok: false, kind: "timeout", dispatched: true, code: "57014" });
    expect(await read("SELECT 1")).toMatchObject({ ok: true, rows: [["1"]] });
  });
  it("releases a session advisory lock for another connection", async () => {
    expect(await read("SELECT pg_advisory_lock(134)")).toMatchObject({ ok: true });
    // The backend can process the disconnect just after the driver exits.
    await expect
      .poll(
        async () => (await observer.query("SELECT pg_try_advisory_xact_lock(134) AS free")).rows,
      )
      .toEqual([{ free: true }]);
  });
  it.each([
    ["PREPARE probe AS SELECT 1", "SELECT name FROM pg_prepared_statements WHERE name = 'probe'"],
    [
      "DECLARE probe CURSOR WITH HOLD FOR SELECT 1",
      "SELECT name FROM pg_cursors WHERE name = 'probe'",
    ],
    ["LISTEN probe", "SELECT pg_listening_channels()"],
    [
      "SELECT set_config('probe.flag', 'yes', false)",
      "SELECT 1 WHERE current_setting('probe.flag', true) IS NOT NULL",
    ],
  ])("leaves no session state after %s", async (sql, inspect) => {
    expect(await read(sql)).toMatchObject({ ok: true });
    expect(await read(inspect)).toMatchObject({ ok: true, rows: [] });
  });
  it("takes an ordinary table lock during a read", async () => {
    expect(
      await read(`SELECT EXISTS (SELECT FROM pg_locks WHERE pid = pg_backend_pid()
      AND relation = '${table}'::regclass AND mode = 'AccessShareLock' AND granted)
      FROM ${table} LIMIT 1`),
    ).toMatchObject({ ok: true, rows: [["t"]] });
  });
  it("allows ANALYZE as the table owner", async () => {
    expect(await read(`ANALYZE ${table}`)).toMatchObject({ ok: true });
  });
  it("runs the approved statement as the saved login", async () => {
    expect(await read("SELECT SESSION_USER, CURRENT_USER")).toMatchObject({
      ok: true,
      rows: [["gatekeeper_test", "gatekeeper_test"]],
    });
  });
  it("resolves routine candidates on the execution backend before handing off any SQL", async () => {
    const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
    const { postgresRoutines } = await import("../../service/src/postgres-input.ts");
    expect(await loadPgParser()).toBe(true);
    const auto = (sql: string) => {
      const routineCheck = postgresRoutines(sql);
      expect(routineCheck, sql).not.toBeNull();
      const job = { ...request({ sql }), routineCheck };
      return executor.run(job);
    };
    await observer.query(`
      CREATE FUNCTION ${schema}.lower(text) RETURNS text IMMUTABLE LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'must not plan'; END $$;
      CREATE FUNCTION ${schema}.plus(int,int) RETURNS int IMMUTABLE LANGUAGE sql AS 'SELECT $1 + $2';
      CREATE OPERATOR ${schema}.+ (FUNCTION=${schema}.plus, LEFTARG=int, RIGHTARG=int);
      CREATE FUNCTION ${schema}.reaches(int,int) RETURNS boolean IMMUTABLE LANGUAGE sql AS 'SELECT true';
      CREATE OPERATOR ${schema}.>= (FUNCTION=${schema}.reaches, LEFTARG=int, RIGHTARG=int);
      CREATE FUNCTION ${schema}.length(int, int, int) RETURNS int IMMUTABLE LANGUAGE sql AS 'SELECT 0';
      CREATE FUNCTION ${schema}.upper(text, int DEFAULT 0) RETURNS text IMMUTABLE LANGUAGE sql AS 'SELECT $1';
      CREATE FUNCTION ${schema}.initcap(VARIADIC text[]) RETURNS text IMMUTABLE LANGUAGE sql AS 'SELECT $1[1]';
      CREATE AGGREGATE ${schema}.total(int) (SFUNC=int4pl, STYPE=int);
      CREATE DOMAIN ${schema}.counter AS int CHECK (VALUE > 0);
      CREATE TABLE ${schema}.custom (v ${schema}.counter);
      CREATE SCHEMA IF NOT EXISTS routine_ext;
      CREATE EXTENSION IF NOT EXISTS hstore WITH SCHEMA routine_ext;
    `);
    expect(
      (
        await observer.query(
          "SELECT bool_and(oid>=16384) AS added FROM pg_proc WHERE pronamespace='routine_ext'::regnamespace",
        )
      ).rows[0].added,
    ).toBe(true);
    expect(
      (
        await observer.query(`SELECT bool_and(oid<16384) AS builtin FROM pg_proc
      WHERE proname IN ('lower','count','row_number','current_setting') AND pronamespace='pg_catalog'::regnamespace`)
      ).rows[0].builtin,
    ).toBe(true);
    expect(
      (
        await observer.query(`SELECT bool_and(oid>=16384) AS added FROM pg_proc
      WHERE pronamespace='${schema}'::regnamespace`)
      ).rows[0].added,
    ).toBe(true);
    const held = { ok: false, dispatched: false, kind: "routines" };
    expect(await auto("SELECT lower('ABC'), 2+3")).toMatchObject({ rows: [["abc", "5"]] });
    await observer.query(`ALTER ROLE gatekeeper_test SET search_path = ${schema}, pg_catalog`);
    try {
      expect(await auto("SELECT lower('ABC')")).toMatchObject({
        ...held,
        name: `${schema}.lower`,
        custom: true,
      });
      for (const sql of [
        `SELECT ${schema}.lower('ABC')`,
        "SELECT 2+3",
        "SELECT 2 BETWEEN 1 AND 3",
        `SELECT 2 OPERATOR(${schema}.+) 3`,
        "SELECT total(price) OVER () FROM items",
        "SELECT total(price) FROM items",
        "SELECT '1'::counter",
        "SELECT counter('1')",
        "SELECT routine_ext.hstore('key','data')",
        "SELECT unknown_routine(1)",
        "SELECT 1 WHERE EXISTS (SELECT lower('x'))",
        "SELECT length(1, 2, 3)",
        "SELECT upper('a')",
        "SELECT initcap('a')",
        "SELECT initcap('a', 'b')",
        "SELECT ('1').counter",
        "SELECT a.v ->> 'ref' FROM items CROSS JOIN LATERAL jsonb_array_elements('[{}]'::jsonb) a(v)",
      ])
        expect(await auto(sql), sql).toMatchObject(held);
      expect(await auto("SELECT * FROM custom")).toMatchObject({
        ...held,
        kind: "relations",
        name: `${schema}.custom`,
      });
      // A user overload that cannot take the call's argument count stays out of scope.
      expect(await auto("SELECT length('abc')")).toMatchObject({ ok: true, rows: [["3"]] });
      for (const sql of [
        "SELECT pg_catalog.lower('ABC')",
        "SELECT 2 OPERATOR(pg_catalog.+) 3",
        "SELECT 1 WHERE current_setting('transaction_read_only') IS NOT NULL",
        "SELECT count(*), row_number() OVER () FROM items",
        "WITH wanted(id) AS (VALUES (1),(2)) SELECT * FROM wanted WHERE id IN (1,2)",
        "SELECT json_build_object('rows',COALESCE(json_agg(json_build_object('id',id)),'[]'::json)) FROM items",
      ])
        expect(await auto(sql), sql).toMatchObject({ ok: true });
      expect(await auto("SELECT missing FROM items")).toMatchObject({
        dispatched: true,
        code: "42703",
      });
      expect(await auto("DELETE FROM items")).toMatchObject({ dispatched: true, code: "25006" });
      await observer.query(`CREATE FUNCTION ${schema}.convert_id(int) RETURNS uuid IMMUTABLE LANGUAGE sql AS 'SELECT NULL::uuid';
        CREATE CAST (int AS uuid) WITH FUNCTION ${schema}.convert_id(int)`);
      try {
        expect(await auto("SELECT 1::uuid")).toMatchObject(held);
      } finally {
        await observer.query("DROP CAST (int AS uuid)");
      }
    } finally {
      await observer.query("ALTER ROLE gatekeeper_test RESET search_path");
    }
  }, 20000);

  describe("types, functions and operators added to the database", () => {
    // In a read, each function below raises. Outside one it lets the test store its rows.
    const code = (name: string, args: string, returns: string, value: string) =>
      `CREATE FUNCTION ${name}(${args}) RETURNS ${returns} IMMUTABLE PARALLEL SAFE LANGUAGE plpgsql
        AS $$ BEGIN
          IF current_setting('transaction_read_only') = 'on' THEN RAISE 'added code ran'; END IF;
          RETURN ${value}; END $$;`;
    // shell_in and shell_out always raise. A base type takes no body written in SQL.
    const base = `
      CREATE TYPE mood AS ENUM ('good', 'bad');
      CREATE TABLE plain (id int, t text, j json, b bytea);
      INSERT INTO plain VALUES (1, 'x', '{"k": 1}', 'x');
      CREATE TABLE moods (id int, m mood);
      INSERT INTO moods VALUES (1, 'good'), (2, 'bad');
      CREATE TYPE token;
      CREATE FUNCTION token_in(cstring) RETURNS token IMMUTABLE STRICT LANGUAGE internal AS 'shell_in';
      CREATE FUNCTION token_out(token) RETURNS cstring IMMUTABLE STRICT LANGUAGE internal AS 'shell_out';
      CREATE TYPE token (INPUT = token_in, OUTPUT = token_out, LIKE = text);
      CREATE CAST (text AS token) WITHOUT FUNCTION;
      CREATE TABLE tokens (id int, v token);
      INSERT INTO tokens VALUES (1, 'x'::text::token);
      ${code("same", "token, token", "boolean", "true")}
      CREATE OPERATOR = (FUNCTION = same, LEFTARG = token, RIGHTARG = token);
      CREATE OPERATOR ## (FUNCTION = same, LEFTARG = token, RIGHTARG = token);
      CREATE OPERATOR |/ (FUNCTION = same, LEFTARG = token, RIGHTARG = token);`;
    let auto: (sql: string) => Promise<RunOutcome>;
    // The names resolve in this schema, as in a public schema that holds everything.
    const inSchema = async (added: string, check: (schema: string) => Promise<void>) => {
      const name = `added_${randomUUID().replaceAll("-", "")}`;
      await observer.query(`CREATE SCHEMA ${name}; SET search_path = ${name}, routine_ext`);
      try {
        await observer.query(base + added);
        await observer.query(`ALTER ROLE gatekeeper_test SET search_path = ${name}, routine_ext`);
        await check(name);
      } finally {
        await observer.query(`ALTER ROLE gatekeeper_test RESET search_path;
          RESET search_path; DROP SCHEMA ${name} CASCADE`);
      }
    };
    beforeAll(async () => {
      const { loadPgParser } = await import("../../sql/src/pg/parse.ts");
      const input = await import("../../service/src/postgres-input.ts");
      expect(await loadPgParser()).toBe(true);
      auto = (sql) => {
        const routineCheck = input.postgresRoutines(sql);
        expect(routineCheck, sql).not.toBeNull();
        const permissionCheck = { plan: input.postgresPermissions(sql), marks: [] };
        return executor.run({ ...request({ sql }), routineCheck, permissionCheck } as RunRequest);
      };
      await observer.query(`CREATE SCHEMA IF NOT EXISTS routine_ext;
        CREATE EXTENSION IF NOT EXISTS hstore WITH SCHEMA routine_ext;
        CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA routine_ext`);
    });

    it("runs ordinary reads", async () => {
      await inSchema(
        `CREATE DOMAIN label AS text;
         CREATE TYPE place AS (street text, mood mood);
         CREATE CAST (varchar AS mood) WITH INOUT AS IMPLICIT;
         CREATE TABLE orders (id int, status mood, tags mood[], note label, place place);
         INSERT INTO orders VALUES (1, 'good', '{good,bad}', 'x', '(a,bad)');`,
        async () => {
          for (const [sql, row] of [
            ["SELECT count(*) FROM orders", ["1"]],
            ["SELECT * FROM orders", ["1", "good", "{good,bad}", "x", "(a,bad)"]],
            ["SELECT id FROM orders WHERE status = 'good' AND id = 1", ["1"]],
            ["SELECT id FROM orders WHERE status IN ('good', 'bad')", ["1"]],
            ["SELECT id FROM orders WHERE 'bad' = ANY (tags)", ["1"]],
            ["SELECT status, count(*) FROM orders GROUP BY status ORDER BY status", ["good", "1"]],
            ["SELECT DISTINCT status::text FROM orders", ["good"]],
            ["SELECT to_json(tags), coalesce(note, '') FROM orders", ['["good","bad"]', "x"]],
            ["SELECT lag(note, 1, 'y') OVER () FROM orders", ["y"]],
            ["SELECT o.id FROM orders o JOIN moods m ON m.m = o.status", ["1"]],
            ["SELECT id FROM orders JOIN plain USING (id)", ["1"]],
            // A named type passes under the same conditions as a column of it.
            ["SELECT id FROM orders WHERE status = 'good'::mood", ["1"]],
            ["SELECT id FROM orders WHERE tags = '{good,bad}'::mood[]", ["1"]],
            ["SELECT '(b,good)'::place, 'y'::label", ["(b,good)", "y"]],
            // hstore, citext and token bring operators and functions of these names for their
            // own types.
            ["SELECT id FROM plain WHERE id = 1 AND t = 'x' AND t LIKE 'x%'", ["1"]],
            ["SELECT j -> 'k', t || 'y', id - 1 FROM plain WHERE id < 2", ["1", "xy", "0"]],
            ["SELECT id FROM plain WHERE id IN (SELECT id FROM plain)", ["1"]],
            ["SELECT CASE t WHEN 'x' THEN 1 END FROM plain", ["1"]],
            ["SELECT max(t), min(id), replace(max(t), 'x', 'z') FROM plain", ["x", "1", "z"]],
            // The read leaves the column that would hold it.
            ["SELECT id FROM tokens WHERE id = 1", ["1"]],
            ["SELECT count(*) FROM tokens", ["1"]],
          ] as const)
            expect(await auto(sql), sql).toMatchObject({ ok: true, rows: [row] });
        },
      );
    }, 20_000);

    it("holds a read of a whole row that has a column it cannot check", async () => {
      await inSchema("", async (schema) => {
        for (const sql of [
          "SELECT v FROM tokens",
          "SELECT * FROM tokens",
          "SELECT t FROM tokens t",
          "SELECT json_agg(t) FROM tokens t",
          "SELECT id FROM (SELECT * FROM tokens) t",
          "SELECT id FROM plain JOIN tokens USING (id) ORDER BY v",
          "SELECT id FROM tokens a WHERE EXISTS (SELECT FROM tokens b WHERE b.v IS NULL)",
          // The function could supply this name, so every column counts.
          "SELECT id FROM tokens, lower('x') AS y",
        ])
          expect(await auto(sql), sql).toMatchObject({
            ok: false,
            dispatched: false,
            kind: "relations",
            name: `${schema}.tokens`,
          });
      });
    }, 20_000);

    // `holder` is what the card names: a table, or a function the read calls. A read held by an
    // operator, or by a type it names, has none. Every operator here shares its name with one of
    // PostgreSQL's, so a query that ignored the added one would let the read through.
    it.each<[name: string, added: string, sql: string, holder?: string, called?: true]>([
      ["an output function", "", "SELECT v FROM tokens", "tokens"],
      [
        "an output function in an array",
        "CREATE TABLE t (v token[]); INSERT INTO t VALUES (ARRAY['x'::text::token])",
        "SELECT v FROM t",
        "t",
      ],
      [
        "an output function in a domain",
        "CREATE DOMAIN d AS token; CREATE TABLE t (v d); INSERT INTO t VALUES ('x'::text::token)",
        "SELECT v FROM t",
        "t",
      ],
      [
        "an output function in a composite",
        "CREATE TYPE c AS (v token); CREATE TABLE t (v c); INSERT INTO t VALUES (ROW('x'::text::token))",
        "SELECT v FROM t",
        "t",
      ],
      [
        "the comparison of a range",
        `${code("compare", "int, int", "int", "$1 - $2")}
         CREATE OPERATOR CLASS own FOR TYPE int USING btree AS OPERATOR 1 <, OPERATOR 2 <=,
           OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 compare(int, int);
         CREATE TYPE span AS RANGE (SUBTYPE = int, SUBTYPE_OPCLASS = own);
         CREATE TABLE t (v span); INSERT INTO t VALUES ('[1,5)')`,
        "SELECT v @> 3 FROM t",
        "t",
      ],
      [
        "an operator class",
        `${code("compare", "mood, mood", "int", "0")}
         CREATE OPERATOR CLASS own DEFAULT FOR TYPE mood USING btree AS FUNCTION 1 compare(mood, mood)`,
        "SELECT greatest(m, m) FROM moods",
        "moods",
      ],
      [
        "the comparison of a partition key the read leaves out",
        `${code("compare", "mood, mood", "int", "enum_cmp($1, $2)")}
         CREATE OPERATOR CLASS own FOR TYPE mood USING btree AS
           OPERATOR 3 pg_catalog.=(anyenum, anyenum), FUNCTION 1 compare(mood, mood);
         CREATE TABLE t (id int, m mood) PARTITION BY LIST (m own);
         CREATE TABLE t1 PARTITION OF t FOR VALUES IN ('good');
         CREATE TABLE t2 PARTITION OF t FOR VALUES IN ('bad')`,
        "SELECT count(*) FROM t",
        "t",
      ],
      [
        "a cast to JSON",
        `${code("convert", "mood", "json", "'1'")} CREATE CAST (mood AS json) WITH FUNCTION convert(mood)`,
        "SELECT to_json(m) FROM moods",
        "moods",
      ],
      [
        "a cast of an array the read builds",
        `${code("convert", "mood[]", "text", "''")} CREATE CAST (mood[] AS text) WITH FUNCTION convert(mood[])`,
        "SELECT array_agg(m)::text FROM moods",
        "moods",
      ],
      [
        "a cast of a whole row",
        `${code("convert", "plain", "text", "''")} CREATE CAST (plain AS text) WITH FUNCTION convert(plain)`,
        "SELECT p::text FROM plain p",
        "plain",
      ],
      [
        "a domain check",
        `${code("valid", "text", "boolean", "true")} CREATE DOMAIN d AS text CHECK (valid(VALUE));
         CREATE TABLE t (v d[]); INSERT INTO t VALUES ('{x}')`,
        "SELECT array_position(v, 'x') FROM t",
        "t",
      ],
      [
        "a domain check that holds its call in a text",
        `${code("valid", "text", "boolean", "true")}
         CREATE DOMAIN d AS text CHECK (query_to_xml('SELECT valid(NULL)', true, true, '') IS NOT NULL);
         CREATE TABLE t (v d[]); INSERT INTO t VALUES ('{x}')`,
        "SELECT array_position(v, 'x') FROM t",
        "t",
      ],
      ["the input function of a type it names", "", "SELECT 'x'::token"],
      [
        "the check of a domain it names",
        `${code("valid", "text", "boolean", "true")} CREATE DOMAIN d AS text CHECK (valid(VALUE))`,
        "SELECT 'x'::d",
      ],
      [
        "the check of a domain in a row it names",
        `${code("valid", "text", "boolean", "true")} CREATE DOMAIN d AS text CHECK (valid(VALUE));
         CREATE TABLE t (v d)`,
        "SELECT json_populate_record(NULL::t, json_build_object('v', plain.t)) FROM plain",
      ],
      [
        "a cast of a type it names",
        `${code("convert", "mood", "json", "'1'")} CREATE CAST (mood AS json) WITH FUNCTION convert(mood)`,
        "SELECT to_json(CASE WHEN id = 1 THEN 'good'::mood END) FROM plain",
      ],
      ["an operator on two literals", "", "SELECT 'x' |/ 'y'"],
      ["an operator on a literal cast to unknown", "", "SELECT 'x'::unknown |/ 'y'"],
      // PostgreSQL gives a literal back untyped from a pseudo-type, in each notation.
      ["an operator on a literal passed to unknown", "", "SELECT unknown('x') |/ 'y'"],
      ["an operator on the field unknown of a literal", "", "SELECT ('x').unknown |/ 'y'"],
      ["an operator on a literal passed to unknownin", "", "SELECT 'y' |/ unknownin('x')"],
      ["an operator on a field of a row of literals", "", "SELECT 'y' |/ (ROW('x')).f1"],
      [
        "an operator on a field of a row from a subquery",
        "",
        "SELECT 'y' |/ (r.x).f1 FROM (SELECT ROW('x') AS x) r",
      ],
      [
        "a function on a literal cast to anyelement",
        code("shown", "token", "text", "''"),
        "SELECT ('x'::anyelement).shown",
      ],
      [
        "an operator on a literal and a built-in type",
        `${code("same", "json, token", "boolean", "true")}
         CREATE OPERATOR = (FUNCTION = same, LEFTARG = json, RIGHTARG = token)`,
        "SELECT CASE j WHEN 'x' THEN 1 END FROM plain",
      ],
      [
        "an operator reached by an implicit cast from a built-in type",
        "CREATE CAST (int AS token) WITH INOUT AS IMPLICIT",
        "SELECT id ## id FROM plain",
      ],
      [
        "an operator reached by an implicit cast from an added type",
        "CREATE CAST (mood AS token) WITH INOUT AS IMPLICIT",
        "SELECT m ## m FROM moods",
        "moods",
      ],
      [
        "a function on a literal",
        code("shout", "token", "text", "''"),
        "SELECT shout('x')",
        "shout",
        true,
      ],
      [
        "a function on a column and a literal",
        code("shout", "int, token", "text", "''"),
        "SELECT shout(id, 'x') FROM plain",
        "shout",
        true,
      ],
      [
        "a function with a default of an added type",
        code("shout", "int, token DEFAULT 'x'::text::token", "text", "''"),
        "SELECT shout(id) FROM plain",
        "shout",
        true,
      ],
      [
        "a function reached by an implicit cast",
        `${code("shout", "token", "text", "''")} CREATE CAST (int AS token) WITH INOUT AS IMPLICIT`,
        "SELECT shout(id) FROM plain",
        "shout",
        true,
      ],
    ])("holds a read that can run %s", async (_name, added, sql, holder, called) => {
      await inSchema(added, async (schema) => {
        const held = await auto(sql);
        expect(held).toMatchObject({
          ok: false,
          dispatched: false,
          kind: holder && !called ? "relations" : "routines",
          ...(holder && { name: `${schema}.${holder}` }),
          ...(called && { custom: true }),
        });
        // Once a person approves it, the added code does run: it raises, or a shell function does.
        const approved = await read(sql);
        expect(approved).toMatchObject({ ok: false, dispatched: true, kind: "database" });
        expect(["P0001", "0A000"]).toContain((approved as { code?: string }).code);
      });
    });
  });

  it("inspects unqualified names in the original search path", () => {
    expect(nativeFacts(config, "pg_class")).toMatchObject([
      { name: "pg_class", columns: expect.arrayContaining(["relname"]) },
    ]);
  });
});

for (const name of ["reference", "native"]) {
  describe.runIf(name === "reference" || process.env.GATEKEEPER_TEST_NATIVE === "1")(
    `${name} connection checks`,
    () => {
      it.each([
        ["16.0", "accepted", true],
        ["14.1", "22023", true],
        ["16.0", "42704", true],
        ["16.0", "08P01", false],
        ["16.0", "lost", false],
      ] as const)("handles the interval on %s (%s)", async (serverVersion, code, usable) => {
        const setting =
          "SAVEPOINT gatekeeper_check; SET LOCAL client_connection_check_interval = 2000; RELEASE SAVEPOINT gatekeeper_check";
        const recovery =
          "ROLLBACK TO SAVEPOINT gatekeeper_check; RELEASE SAVEPOINT gatekeeper_check";
        const server = await peer({
          serverVersion,
          onSimple(sql, reply) {
            if (sql === setting && code !== "accepted") {
              if (code === "lost") return reply.destroy();
              return reply.send(
                backend.commandComplete("SAVEPOINT"),
                backend.error(code, "refused"),
                backend.ready("E"),
              );
            }
            reply.send(
              ...sql.split(";").map(() => backend.commandComplete("OK")),
              backend.ready(sql === "ROLLBACK" ? "I" : "T"),
            );
          },
        });
        const config = target(server.port);
        const app = name === "native" ? native(config) : undefined;
        const exec = app ?? createPgExecutor(config);
        try {
          if (app) expect(await app.probe()).toBe(usable);
          const result = await exec.run(request());
          expect(result).toMatchObject(
            usable
              ? { ok: true, rows: [["1"]] }
              : { ok: false, kind: "connection", dispatched: false },
          );
          for (const seen of server.connections) {
            expect(seen.simple.filter((sql) => sql.includes("gatekeeper_check"))).toEqual(
              usable && code !== "accepted" ? [setting, recovery] : [setting],
            );
            if (!usable) expect(seen.parsed).toEqual([]);
          }
        } finally {
          await exec.close();
          await server.close();
        }
      });
    },
  );
}

describe.runIf(process.env.GATEKEEPER_TEST_NATIVE === "1")("native read", () => {
  it("does not dispatch when PostgreSQL rejects the cursor", async () => {
    const server = await peer({}, true);
    try {
      expect(await run(server.port, request())).toMatchObject({
        ok: false,
        kind: "connection",
        dispatched: false,
      });
      expect(server.connections[0]?.simple.at(-1)).toBe(guard);
      expect(server.connections[0]?.parsed).toEqual([]);
    } finally {
      await server.close();
    }
  });
  it.each([300_000, 0])(
    "applies the %i ms limit to a read before sending its SQL",
    async (timeoutMs) => {
      const server = await peer({
        onStatement(_sql, reply) {
          reply.send(...rowsReply([["n", 23]], [["1"]]));
        },
      });
      try {
        expect(await run(server.port, request({ timeoutMs, sql: "SELECT 1" }))).toMatchObject({
          ok: true,
        });
        expect(server.connections[0]?.simple).toEqual([
          "BEGIN TRANSACTION READ ONLY",
          ...(timeoutMs ? [statementLimit(timeoutMs)] : []),
          "SELECT pg_catalog.current_database()",
          guard,
          "ROLLBACK",
        ]);
      } finally {
        await server.close();
      }
    },
  );
  it("refuses a connection that actually opened a different database", async () => {
    const server = await peer({ actualDatabase: "analytics" });
    try {
      expect(await run(server.port, request())).toMatchObject({ ok: false, dispatched: false });
      expect(server.connections[0].parsed).toEqual([]);
    } finally {
      await server.close();
    }
  });
  it("sends one unchanged extended statement, preserves text and stops on the first excess row", async () => {
    const columns: [string, number][] = [
      ["a", 20],
      ["a", 25],
      ["b", 25],
      ["c", 25],
    ];
    const row = ["9007199254740993", "  é ", "", null];
    const results = [[row], [row, row], [row, row], [["x".repeat(200000), "", "", null]]];
    const server = await peer({
      finishCancel: true,
      onStatement(_sql, reply) {
        reply.send(...rowsReply(columns, results.shift()!));
      },
    });
    try {
      const first = request({ maxRows: 1, maxBytes: 21 });
      expect(await run(server.port, first)).toEqual({
        ok: true,
        truncated: false,
        fields: columns.map(([name, typeOid]) => ({ name, typeOid })),
        rows: [row],
      });
      expect(server.connections[0]?.parsed).toEqual([first.sql]);
      expect(server.connections[0]?.simple).toEqual([
        "BEGIN TRANSACTION READ ONLY",
        statementLimit(1000),
        "SELECT pg_catalog.current_database()",
        guard,
        "ROLLBACK",
      ]);
      expect(await run(server.port, request({ maxRows: 1 }))).toMatchObject({
        ok: true,
        rows: [row],
        truncated: true,
      });
      expect(await run(server.port, request({ maxBytes: 41 }))).toMatchObject({
        ok: true,
        rows: [row],
        truncated: true,
      });
      expect(await run(server.port, request())).toMatchObject({
        ok: true,
        rows: [],
        truncated: true,
      });
      for (const conn of server.connections.slice(1)) {
        await conn.closed;
        expect(conn.simple).not.toContain("ROLLBACK");
      }
    } finally {
      await server.close();
    }
  });
  it("keeps SQLSTATE and hides server diagnostics before and after dispatch", async () => {
    const canary = randomUUID();
    const server = await peer({
      beforeAuth(seen, reply) {
        if (seen.index === 0) {
          reply.send(backend.error("28P01", canary, "FATAL"));
          return false;
        }
      },
      onStatement(_sql, reply, seen) {
        if (seen.index === 3) return reply.destroy();
        reply.send(backend.error(seen.index === 1 ? "25006" : "42601", canary), backend.ready("E"));
      },
    });
    try {
      for (const [code, kind, dispatched] of [
        ["28P01", "connection", false],
        ["25006", "database", true],
        ["42601", "database", true],
      ]) {
        const error = await run(server.port, request());
        expect(error).toMatchObject({ code, kind, dispatched });
        expect(JSON.stringify(error)).not.toContain(canary);
      }
      expect(await run(server.port, request())).toMatchObject({
        kind: "connection",
        dispatched: true,
      });
    } finally {
      await server.close();
    }
  });

  it.each(["disable", "require"] as const)(
    "coalesces Stop on the same backend with TLS mode %s and waits for a statement outcome",
    async (mode) => {
      const credentials = mode === "require" ? (await makeCertificates()).forName : undefined;
      const started = Promise.withResolvers<void>();
      let answer: () => void = () => {};
      let stops = 0;
      const server = await peer({
        tls: () => credentials,
        finishCancel: true,
        onStatement(_sql, reply) {
          answer = () => reply.send(backend.error("57014", "stopped"), backend.ready("E"));
          started.resolve();
        },
        onCancel() {
          stops++;
        },
      });
      const exec = native({ ...target(server.port), tls: { mode } });
      try {
        const req = request({ timeoutMs: 0 });
        const result = exec.run(req);
        await started.promise;
        expect(await exec.run(req)).toMatchObject({ kind: "refused", dispatched: false });
        expect(await Promise.all([exec.cancel(req), exec.cancel(req)])).toEqual([
          { kind: "sent" },
          { kind: "sent" },
        ]);
        expect(stops).toBe(1);
        expect(server.connections.map((seen) => seen.tls)).toEqual([!!credentials, !!credentials]);
        expect(server.connections[1].cancel).toEqual({ processID: 4242, secretKey: 1234 });
        answer();
        expect(await result).toMatchObject({ kind: "cancelled", dispatched: true, code: "57014" });
        expect(await exec.cancel(req)).toEqual({ kind: "notFound" });
      } finally {
        await exec.close();
        await server.close();
      }
    },
  );
  it("refuses malformed Unicode without consuming the attempt and never reuses a completed attempt", async () => {
    const server = await peer({});
    const exec = native(target(server.port));
    const req = request();
    try {
      expect(await exec.run({ ...req, sql: "\ud800" })).toMatchObject({
        kind: "refused",
        dispatched: false,
      });
      expect(await exec.run({ ...req, sql: "a\0b" })).toMatchObject({
        kind: "refused",
        dispatched: false,
      });
      expect(await exec.run(req)).toMatchObject({ ok: true });
      expect(await exec.run(req)).toMatchObject({ kind: "refused", dispatched: false });
      expect(server.connections.length).toBe(1);
    } finally {
      await exec.close();
      await server.close();
    }
  });
  it("bounds stalls, setup cancellation and an expired lease before handoff", async () => {
    const server = await peer({
      beforeAuth() {
        return new Promise(() => {});
      },
    });
    const exec = native(target(server.port));
    try {
      const req = request();
      const result = exec.run(req);
      expect(await exec.cancel(req)).toEqual({ kind: "sent" });
      expect(await result).toMatchObject({ kind: "cancelled", dispatched: false });
      expect(await run(server.port, request(), Date.now() + 250)).toMatchObject({
        kind: "refused",
        dispatched: false,
      });
      expect(server.connections.every((s) => s.parsed.length === 0)).toBe(true);
      const next = exec.run(request());
      await Promise.all([exec.close(), exec.close()]);
      expect(await next).toMatchObject({ kind: "connection", dispatched: false });
      expect(await exec.run(request())).toMatchObject({ kind: "refused" });
    } finally {
      await exec.close();
      await server.close();
    }
  });
  it.each(["close", "cap"])("cancels the backend before %s ends a read", async (reason) => {
    const started = Promise.withResolvers<void>();
    const server = await peer({
      finishCancel: true,
      onStatement(_sql, reply) {
        started.resolve();
        if (reason === "cap") reply.send(...rowsReply([["n", 23]], [["1"], ["2"]]).slice(0, -2));
      },
    });
    const exec = native(target(server.port));
    try {
      const result = exec.run(request({ timeoutMs: 0, maxRows: 1 }));
      await started.promise;
      if (reason === "close") await exec.close();
      expect(await result).toMatchObject(
        reason === "close"
          ? { kind: "connection", dispatched: true }
          : { truncated: true, rows: [["1"]] },
      );
      expect(server.connections[1]?.cancel).toEqual({ processID: 4242, secretKey: 1234 });
    } finally {
      await exec.close();
      await server.close();
    }
  });
  it("reports a hang after dispatch as uncertain and reaps the process", async () => {
    const server = await peer({ onStatement() {} });
    try {
      expect(await run(server.port, request({ timeoutMs: 100 }))).toMatchObject({
        kind: "timeout",
        dispatched: true,
      });
      await server.connections[0].closed;
    } finally {
      await server.close();
    }
  });
  it("interrupts a stalled readiness probe and reaps the child on exit", async () => {
    const started = Promise.withResolvers<void>();
    const server = await peer({
      onSimple() {
        started.resolve();
      },
    });
    const exec = native(target(server.port));
    try {
      const result = exec.probe();
      await started.promise;
      const closing = performance.now();
      await exec.close();
      expect(await result).toBe(false);
      await server.connections[0].closed;
      expect(performance.now() - closing).toBeLessThan(2000);
    } finally {
      await exec.close();
      await server.close();
    }
  });
  it("keeps a completed result after the lease expires and rollback stalls", async () => {
    const lease = Date.now() + 1200;
    const server = await peer({
      onSimple(sql, reply) {
        if (sql === "ROLLBACK") return;
        reply.send(backend.commandComplete(sql.split(" ")[0]!), backend.ready("T"));
      },
      onStatement(_sql, reply) {
        setTimeout(() => reply.send(...rowsReply([["n", 23]], [["42"]])), lease - Date.now() + 100);
      },
    });
    try {
      expect(await run(server.port, request({ timeoutMs: 3000 }), lease)).toMatchObject({
        ok: true,
        rows: [["42"]],
      });
      await server.connections[0].closed;
      expect(server.connections[0].simple.at(-1)).toBe("ROLLBACK");
    } finally {
      await server.close();
    }
  });
  it("ends an unconfirmed stop even without auto-stop", async () => {
    const started = Promise.withResolvers<void>();
    const server = await peer({
      onStatement() {
        started.resolve();
      },
    });
    const exec = native(target(server.port));
    try {
      const req = request({ timeoutMs: 0 });
      const result = exec.run(req);
      await started.promise;
      expect(await exec.cancel(req)).toMatchObject({ kind: "error" });
      expect(await result).toMatchObject({ kind: "connection", dispatched: true });
      await server.connections[0].closed;
    } finally {
      await exec.close();
      await server.close();
    }
  }, 6000);
});
