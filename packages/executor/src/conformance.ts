// The conformance suite: what any executor must show through the contract alone, against a
// PostgreSQL seeded with test-db/postgres/01-init.sql. It writes nothing and opens no connection
// of its own, so an adapter around an executor in another process runs the same cases.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor, ExecutorConfig, RunOutcome, RunRequest } from "./contract.ts";

export interface ConformanceOptions {
  name: string;
  create(config: ExecutorConfig): Executor;
  // The fixture disables preparation. A stricter adapter can prevent it in the transaction.
  prepareCode?: string;
  // Skipped when absent.
  target: ExecutorConfig | undefined;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export function conformance({ name, create, target, prepareCode = "55000" }: ConformanceOptions) {
  describe.skipIf(!target)(`${name}: executor conformance`, () => {
    let executor: Executor;
    let next = 0;
    beforeAll(() => {
      executor = create(target!);
    });
    afterAll(() => executor?.close());

    const request = (sql: string, extra: Partial<RunRequest> = {}): RunRequest => ({
      attemptId: `${name}-${Date.now()}-${++next}`,
      sql,
      access: "read",
      deadline: Date.now() + 60_000,
      timeoutMs: 10_000,
      maxRows: 1_000,
      maxBytes: 1_000_000,
      ...extra,
    });
    const run = (sql: string, extra?: Partial<RunRequest>) => executor.run(request(sql, extra));
    const rows = async (sql: string) => {
      const outcome = await run(sql);
      if (!outcome.ok) throw new Error(`${sql}: ${JSON.stringify(outcome)}`);
      return outcome.rows;
    };
    const expectFailure = (outcome: RunOutcome, expected: Record<string, unknown>) => {
      expect(outcome).toMatchObject({ ok: false, ...expected });
      if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
    };

    describe("read-only, enforced by the database", () => {
      // Values, not only counts, so an UPDATE that changed nothing's count still shows.
      const state = () =>
        rows(
          `select (select string_agg(id || ':' || sku || ':' || price, ',' order by id) from products),
                  (select count(*) from order_items),
                  (select last_value from products_id_seq),
                  (select count(*) from pg_class where relname = 'conformance_probe')`,
        );

      it.each([
        ["INSERT", "insert into products (sku, product_name, price) values ('SKU-9001', 'x', 1)"],
        ["UPDATE", "update products set price = price + 1"],
        ["DELETE", "delete from order_items"],
        ["CREATE TABLE", "create table conformance_probe (id int)"],
        [
          "a write in a CTE",
          "with gone as (delete from order_items returning id) select count(*) from gone",
        ],
        ["nextval", "select nextval('products_id_seq')"],
        ["SELECT FOR UPDATE", "select id from products for update"],
        ["a function that writes", "select add_product('SKU-9001')"],
      ])("refuses %s with 25006 and changes nothing", async (_label, sql) => {
        const before = await state();
        expectFailure(await run(sql), { kind: "database", code: "25006", dispatched: true });
        expect(await state()).toEqual(before);
      });

      it("refuses PREPARE TRANSACTION", async () => {
        expectFailure(await run("prepare transaction 'conformance'"), {
          kind: "database",
          code: prepareCode,
          dispatched: true,
        });
      });
    });

    describe("one statement per run, enforced by the server", () => {
      it.each([
        ["two statements", "select 1; select 2"],
        ["a COMMIT before a statement", "commit; select 1"],
      ])("refuses %s", async (_label, sql) => {
        expectFailure(await run(sql), { kind: "database", code: "42601", dispatched: true });
      });

      it("refuses a DO block that commits", async () => {
        expectFailure(await run("do $$ begin commit; end $$"), {
          kind: "database",
          code: "2D000",
          dispatched: true,
        });
      });

      it("accepts semicolons inside a literal and a comment", async () => {
        expect(await rows("select ';' as a /* ; */ -- ;")).toEqual([[";"]]);
      });

      it.each(["-- only a comment", "   "])(
        "answers an empty statement %j with nothing",
        async (sql) => {
          expect(await run(sql)).toEqual({ ok: true, fields: [], rows: [], truncated: false });
        },
      );
    });

    describe("each run in its own session", () => {
      it("forgets a setting made by an earlier run", async () => {
        await rows("select set_config('conformance.probe', 'on', false)");
        expect(await rows("select current_setting('conformance.probe', true)")).toEqual([[null]]);
      });

      it("releases a session lock when the run ends", async () => {
        await rows("select pg_advisory_lock(424242)");
        expect(await rows("select pg_try_advisory_lock(424242)")).toEqual([["t"]]);
      });
    });

    describe("results", () => {
      it("returns values as PostgreSQL's text, NULL as null", async () => {
        expect(
          await rows(
            `select 9007199254740993::bigint, 1.10::numeric, '{"a": 1}'::json, array[1, 2]::int[],
                    null::text, ''::text, 'é漢😀'::text`,
          ),
        ).toEqual([["9007199254740993", "1.10", '{"a": 1}', "{1,2}", null, "", "é漢😀"]]);
      });

      it("returns setting-dependent values exactly as the server's own text output", async () => {
        const [row] = await rows(
          `select now(), now()::text, '\\x0102'::bytea, '\\x0102'::bytea::text,
                  interval '1 day 2 hours', (interval '1 day 2 hours')::text`,
        );
        expect(row![0]).toBe(row![1]);
        expect(row![2]).toBe(row![3]);
        expect(row![4]).toBe(row![5]);
      });

      it("keeps two columns with one name, by position, with their type OIDs", async () => {
        expect(await run("select 1::int4 as a, 'x'::text as a")).toEqual({
          ok: true,
          fields: [
            { name: "a", typeOid: 23 },
            { name: "a", typeOid: 25 },
          ],
          rows: [["1", "x"]],
          truncated: false,
        });
      });

      it("returns the fields of an empty result", async () => {
        expect(await run("select id from products where false")).toEqual({
          ok: true,
          fields: [{ name: "id", typeOid: 23 }],
          rows: [],
          truncated: false,
        });
      });

      it("answers a statement with no field list", async () => {
        expect(await run("set local conformance.probe = 'on'")).toEqual({
          ok: true,
          fields: [],
          rows: [],
          truncated: false,
        });
      });
    });

    describe("caps", () => {
      const series = (cell: string, count: number) =>
        `select ${cell} from generate_series(1, ${count})`;

      it("keeps exactly maxRows rows complete and truncates at one more", async () => {
        expect(await run(series("1", 3), { maxRows: 3 })).toMatchObject({ truncated: false });
        expect(await run(series("1", 3), { maxRows: 2 })).toMatchObject({
          ok: true,
          rows: [["1"], ["1"]],
          truncated: true,
        });
      });

      it("counts UTF-8 bytes of the kept cells, and nothing for NULL", async () => {
        expect(await run(series("'ab'", 3), { maxBytes: 6 })).toMatchObject({ truncated: false });
        expect(await run(series("'ab'", 3), { maxBytes: 5 })).toMatchObject({
          rows: [["ab"], ["ab"]],
          truncated: true,
        });
        expect(await run(series("'é'", 2), { maxBytes: 4 })).toMatchObject({ truncated: false });
        expect(await run(series("'é'", 2), { maxBytes: 3 })).toMatchObject({
          rows: [["é"]],
          truncated: true,
        });
        expect(await run(series("null::text", 3), { maxBytes: 1 })).toMatchObject({
          rows: [[null], [null], [null]],
          truncated: false,
        });
      });
    });

    describe("failures", () => {
      it("returns a database error with its SQLSTATE", async () => {
        expectFailure(await run("select 1 / 0"), {
          kind: "database",
          code: "22012",
          dispatched: true,
        });
      });

      it("fails a connection the server refuses, before dispatch", async () => {
        const refused = create({ ...target!, password: `${target!.password}-wrong` });
        try {
          expectFailure(await refused.run(request("select 1")), {
            kind: "connection",
            code: "28P01",
            dispatched: false,
          });
        } finally {
          await refused.close();
        }
      });

      it("fails a run whose session switches to another client encoding", async () => {
        expectFailure(await run("select set_config('client_encoding', 'LATIN1', false), 'é'"), {
          kind: "connection",
          dispatched: true,
        });
      });
    });

    describe("stop and timeout", () => {
      it("asks the backend to detect a vanished client where supported", async () => {
        const sql = `select current_setting('client_connection_check_interval', true)`;
        const outcome = await run(sql, { timeoutMs: 0 });
        expect(outcome).toMatchObject({ ok: true });
        if (outcome.ok) expect([null, "0", "2s"]).toContain(outcome.rows[0]![0]);
      });

      it("preserves the server's statement timeout for Never", async () => {
        expect(
          await run(
            `with observed as materialized (select current_setting('statement_timeout') as value)
             select value = set_config('statement_timeout', null, true) from observed`,
            { timeoutMs: 0 },
          ),
        ).toMatchObject({ ok: true, rows: [["t"]] });
      });

      it("times a statement out on the server", async () => {
        expectFailure(await run("select pg_sleep(10)", { timeoutMs: 200 }), {
          kind: "timeout",
          code: "57014",
          dispatched: true,
        });
      });

      it("answers notFound for an attempt that is not running", async () => {
        expect(await executor.cancel({ attemptId: `${name}-unknown` })).toEqual({
          kind: "notFound",
        });
      });

      it("stops the target run and leaves another one running", async () => {
        // The bystander waits for a session lock the target holds, so it is still running when
        // the cancel goes out, and can only finish once the target's session has ended.
        const key = 600_000 + (Date.now() % 1_000_000);
        const target = request(`select pg_advisory_lock(${key}), pg_sleep(30)`, {
          timeoutMs: 0,
        });
        const bystander = request(`select pg_advisory_lock(${key}), 'bystander'`, {
          timeoutMs: 60_000,
        });
        // Granted and waiting holders of that lock, read by an observer in its own session.
        const holders = `select count(*) filter (where granted) || '/' || count(*) filter (where not granted)
          from pg_locks where locktype = 'advisory' and classid = 0 and objid = ${key} and objsubid = 1`;
        const waitFor = async (expected: string) => {
          let seen: string | null = null;
          for (let i = 0; i < 100 && seen !== expected; i++) {
            if (i > 0) await sleep(50);
            seen = (await rows(holders))[0]![0]!;
          }
          return seen;
        };

        const targetRun = executor.run(target);
        expect(await waitFor("1/0")).toBe("1/0");
        const bystanderRun = executor.run(bystander);
        expect(await waitFor("1/1")).toBe("1/1");

        const stoppedAt = Date.now();
        expect(await executor.cancel({ attemptId: target.attemptId })).toEqual({ kind: "sent" });
        expectFailure(await targetRun, { kind: "cancelled", code: "57014", dispatched: true });
        expect(Date.now() - stoppedAt).toBeLessThan(10_000);
        expect(await bystanderRun).toMatchObject({ ok: true, rows: [["", "bystander"]] });
      }, 30_000);
    });

    describe("attempts", () => {
      it("runs an attempt once", async () => {
        const attempt = request("select 1");
        expect(await executor.run(attempt)).toMatchObject({ ok: true });
        expectFailure(await executor.run(attempt), { kind: "refused", dispatched: false });
      });

      it("refuses an attempt while the same one is still running", async () => {
        const attempt = request("select pg_sleep(0.5)");
        const first = executor.run(attempt);
        expectFailure(await executor.run(attempt), { kind: "refused", dispatched: false });
        expect(await first).toMatchObject({ ok: true });
      });

      it("refuses a deadline already passed", async () => {
        expectFailure(await run("select 1", { deadline: Date.now() - 1 }), {
          kind: "refused",
          dispatched: false,
        });
      });

      it.each([
        { sql: "select 1\u0000" },
        { access: "write" },
        { timeoutMs: -1 },
        { maxRows: -1 },
      ] as Partial<Record<keyof RunRequest, unknown>>[])(
        "refuses %o without using the attempt",
        async (change) => {
          const attempt = request("select 1");
          expectFailure(await executor.run({ ...attempt, ...change } as RunRequest), {
            kind: "refused",
            dispatched: false,
          });
          expect(await executor.run(attempt)).toMatchObject({ ok: true });
        },
      );

      it("refuses every run once closed", async () => {
        const closing = create(target!);
        await closing.close();
        await closing.close();
        expectFailure(await closing.run(request("select 1")), {
          kind: "refused",
          dispatched: false,
        });
      });
    });
  });
}
