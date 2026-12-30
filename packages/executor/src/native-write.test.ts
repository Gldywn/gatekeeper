import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunOutcome } from "./contract.ts";
import {
  backend,
  type FakeOptions,
  makeCertificates,
  type Reply,
  rowsReply,
  type Seen,
  startFake,
  statementLimit,
} from "./fake-peer.ts";
import { type ChangeRequest, native } from "./native-adapter.ts";
import { createPgExecutor } from "./pg.ts";

const guard = "DECLARE gatekeeper_read CURSOR WITH HOLD FOR SELECT 1";
const identity = "SELECT session_user, current_user";
const setup = (timeout = 1000) => [
  "BEGIN TRANSACTION READ WRITE",
  ...(timeout ? [statementLimit(timeout)] : []),
  "SELECT pg_catalog.current_database()",
  guard,
  identity,
];
const target = (port: number) => ({
  host: "127.0.0.1",
  port,
  user: "writer",
  database: "ledger",
  tls: { mode: "disable" as const },
  password: randomUUID(),
  connectTimeoutMs: 5000,
});
const change = (changes: Partial<ChangeRequest> = {}): ChangeRequest => ({
  attemptId: randomUUID(),
  sql: "UPDATE items SET price = 12 WHERE price = 10",
  access: "write",
  timeoutMs: 1000,
  deadline: Date.now() + 10000,
  maxRows: 10,
  maxBytes: 1000,
  ...changes,
});
async function once(port: number, req: ChangeRequest): Promise<RunOutcome> {
  const executor = native(target(port));
  try {
    return await executor.change(req);
  } finally {
    await executor.close();
  }
}
const updated = (count: number) => [
  backend.parseComplete(),
  backend.bindComplete(),
  backend.noData(),
  backend.commandComplete(`UPDATE ${count}`),
  backend.ready("T"),
];

// Answers the setup as PostgreSQL would for the saved login, and ends the transaction on
// COMMIT or ROLLBACK unless onCommit answers instead.
function peer(
  options: FakeOptions & {
    login?: string;
    role?: string;
    onCommit?: (reply: Reply, seen: Seen) => void;
  } = {},
) {
  const { login = "writer", role = login, onCommit, ...rest } = options;
  return startFake({
    onSimple(sql, reply, seen) {
      if (sql === identity)
        return reply.send(
          backend.rowDescription([
            ["session_user", 19],
            ["current_user", 19],
          ]),
          backend.dataRow([login, role]),
          backend.commandComplete("SELECT 1"),
          backend.ready("T"),
        );
      if (sql === "COMMIT" && onCommit) return onCommit(reply, seen);
      const ends = sql === "COMMIT" || sql === "ROLLBACK";
      reply.send(backend.commandComplete(sql.split(" ")[0]!), backend.ready(ends ? "I" : "T"));
    },
    ...rest,
  });
}

describe.runIf(process.env.GATEKEEPER_TEST_NATIVE === "1")("native change", () => {
  it.runIf(process.platform === "darwin").each(["disable", "require"] as const)(
    "checks the pooler's answer on each change and never on a read with TLS mode %s",
    async (mode) => {
      const credentials = mode === "require" ? (await makeCertificates()).forName : undefined;
      const server = await peer({
        tls: () => credentials,
        login: "lino",
        onStatement(sql, reply) {
          reply.send(...(sql === "SELECT 1" ? rowsReply([["n", 23]], [["1"]]) : updated(1)));
        },
      });
      const config = { ...target(server.port), tls: { mode } };
      const original = native(config);
      try {
        expect(await original.probe()).toBe(true);
        expect(server.connections[0]?.simple).not.toContain(identity);
        const { changeUser } = (await original.form("read")) as { changeUser: string };
        expect(changeUser).toBe("lino");
        expect(await original.form("chosen")).toEqual({ changeUser });
        expect(await original.change(change())).toMatchObject({
          kind: "connection",
          dispatched: false,
        });
        expect(
          await original.run({ ...change({ sql: "SELECT 1" }), access: "read" }),
        ).toMatchObject({ ok: true });
        expect(server.connections.at(-1)?.simple).not.toContain(identity);
        const saved = native({ ...config, changeUser });
        try {
          for (const access of ["write", "destructive"] as const) {
            expect(await saved.change(change({ access }))).toMatchObject({
              ok: true,
              affectedRows: 1,
            });
            const seen = server.connections.at(-1)!;
            expect(seen.tls).toBe(mode === "require");
            expect(seen.startup?.user).toBe("writer");
            expect(seen.simple).toEqual([...setup(), "COMMIT"]);
          }
        } finally {
          await saved.close();
        }
      } finally {
        await original.close();
        await server.close();
      }
    },
  );

  it.each([
    ["nova", "nova"],
    ["writer", "writer"],
    ["writer", "lino"],
    ["lino", "nova"],
    ["lino\u0000more", "lino"],
  ])(
    "keeps statements unsent when %s and %s do not both match the saved name",
    async (login, role) => {
      const server = await peer({ login, role });
      const saved = native({ ...target(server.port), changeUser: "lino" });
      try {
        for (const access of ["write", "destructive"] as const) {
          for (const sql of [
            "SELEKT 1",
            access === "write" ? "UPDATE items SET price = 3" : "DELETE FROM items",
          ]) {
            const refusal = await saved.change(change({ access, sql }));
            expect(refusal).toEqual({
              ok: false,
              kind: "connection",
              dispatched: false,
              message: "The connection failed.",
            });
            expect(server.connections.at(-1)?.parsed).toEqual([]);
            expect(server.connections.at(-1)?.simple).toEqual([...setup(), "ROLLBACK"]);
          }
        }
      } finally {
        await saved.close();
        await server.close();
      }
    },
  );

  it("keeps an exact typed login even when it could not be offered as a different user", async () => {
    const user = " writer ";
    const server = await peer({
      login: user,
      onStatement: (_sql, reply) => reply.send(...updated(1)),
    });
    const saved = native({ ...target(server.port), user });
    try {
      expect(await saved.change(change())).toMatchObject({ ok: true });
    } finally {
      await saved.close();
      await server.close();
    }
  });

  it.each([300_000, 0])(
    "commits the unchanged statement as the saved login with a %i ms limit",
    async (timeoutMs) => {
      const server = await peer({ onStatement: (_sql, reply) => reply.send(...updated(2)) });
      try {
        const req = change({ timeoutMs });
        expect(await once(server.port, req)).toEqual({
          ok: true,
          fields: [],
          rows: [],
          truncated: false,
          rowCount: 0,
          affectedRows: 2,
        });
        const [seen] = server.connections;
        expect(seen?.startup?.options).toContain("default_transaction_read_only=on");
        expect(seen?.simple).toEqual([...setup(timeoutMs), "COMMIT"]);
        expect(seen?.parsed).toEqual([req.sql]);
      } finally {
        await server.close();
      }
    },
  );

  it("keeps the contract's run read-only and a change off the read path", async () => {
    const server = await peer();
    const exec = native(target(server.port));
    try {
      const write = { ...change(), access: "write" } as unknown as Parameters<typeof exec.run>[0];
      expect(await exec.run(write)).toMatchObject({ kind: "refused", dispatched: false });
      const read = { ...change(), access: "read" } as unknown as ChangeRequest;
      expect(await exec.change(read)).toMatchObject({ kind: "refused", dispatched: false });
      // A receipt holds at most the 10,000 rows the service accepts.
      expect(await exec.change(change({ maxRows: 10_001 }))).toMatchObject({ kind: "refused" });
      expect(server.connections).toHaveLength(0);
    } finally {
      await exec.close();
      await server.close();
    }
  });

  it("refuses another identity before dispatch", async () => {
    const server = await peer({ login: "other" });
    try {
      expect(await once(server.port, change())).toMatchObject({
        ok: false,
        kind: "connection",
        dispatched: false,
      });
      expect(server.connections[0]?.parsed).toEqual([]);
      expect(server.connections[0]?.simple).toEqual([...setup(), "ROLLBACK"]);
    } finally {
      await server.close();
    }
  });

  it("drains rows past the caps, keeps the total and counts only what the statement changed", async () => {
    const server = await peer({
      onStatement(_sql, reply) {
        const [parse, bind, description, ...rest] = rowsReply([["id", 23]], [["1"], ["2"], ["3"]]);
        rest.splice(-2, 1, backend.commandComplete("UPDATE 3"));
        reply.send(parse!, bind!, description!, ...rest);
      },
    });
    try {
      expect(await once(server.port, change({ maxRows: 1 }))).toEqual({
        ok: true,
        fields: [{ name: "id", typeOid: 23 }],
        rows: [["1"]],
        truncated: true,
        rowCount: 3,
        affectedRows: 3,
      });
      expect(server.connections[0]?.simple.at(-1)).toBe("COMMIT");
    } finally {
      await server.close();
    }
  });

  // The statement's reply with these rows and an UPDATE tag for all of them.
  const updating = (columns: [string, number][], rows: (string | null)[][]) => {
    const [parse, bind, description, ...rest] = rowsReply(columns, rows);
    rest.splice(-2, 1, backend.commandComplete(`UPDATE ${rows.length}`));
    return [parse!, bind!, description!, ...rest];
  };

  it("bounds the receipt by its encoding and commits a valid cut", async () => {
    // 500 bytes of text that take 3,000 once escaped.
    const cell = "\u0001".repeat(500);
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updating([["v", 25]], [[cell], [cell], [cell]])),
    });
    try {
      const outcome = await once(server.port, change({ maxBytes: 4096 }));
      expect(outcome).toEqual({
        ok: true,
        fields: [{ name: "v", typeOid: 25 }],
        rows: [[cell]],
        truncated: true,
        rowCount: 3,
        affectedRows: 3,
      });
      expect(Buffer.byteLength(JSON.stringify(outcome))).toBeLessThanOrEqual(4096);
      expect(server.connections[0]?.simple.at(-1)).toBe("COMMIT");
    } finally {
      await server.close();
    }
  });

  it("finalizes the counts before the cut, even when they push the last row out", async () => {
    const limit = 1000;
    const fields = [{ name: "v", typeOid: 25 }];
    // The receipt as the service stores it, keys in the order the host encodes them.
    const size = (cell: string, n: number) =>
      Buffer.byteLength(
        JSON.stringify({
          affectedRows: n,
          fields,
          rows: [[cell]],
          rowCount: n,
          status: "approved",
          truncated: false,
        }),
      );
    const cell = "a".repeat(limit - size("", 1));
    expect(size(cell, 1)).toBe(limit);
    let rows: string[][] = [];
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updating([["v", 25]], rows)),
    });
    try {
      rows = [[cell]];
      expect(await once(server.port, change({ maxBytes: limit }))).toEqual({
        ok: true,
        fields,
        rows,
        truncated: false,
        rowCount: 1,
        affectedRows: 1,
      });
      // Ten rows make both counts two digits long: the first row no longer fits.
      rows = [[cell], ...Array.from({ length: 9 }, () => ["b"])];
      expect(await once(server.port, change({ maxBytes: limit }))).toEqual({
        ok: true,
        fields,
        rows: [],
        truncated: true,
        rowCount: 10,
        affectedRows: 10,
      });
      for (const seen of server.connections) expect(seen.simple.at(-1)).toBe("COMMIT");
    } finally {
      await server.close();
    }
  });

  it("refuses to commit when even the receipt without rows cannot fit", async () => {
    const name = "\u0001".repeat(200);
    const columns = Array.from({ length: 4 }, (): [string, number] => [name, 25]);
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updating(columns, [[null, null, null, null]])),
    });
    try {
      expect(await once(server.port, change({ maxBytes: 4096 }))).toMatchObject({
        ok: false,
        kind: "database",
        dispatched: true,
        rolledBack: true,
      });
      expect(server.connections[0]?.simple).toEqual([...setup(), "ROLLBACK"]);
    } finally {
      await server.close();
    }
  });

  it("never commits after a late error, even past the cut", async () => {
    const cell = "x".repeat(600);
    const server = await peer({
      onStatement(_sql, reply) {
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.rowDescription([["v", 25]]),
          ...[cell, cell, cell].map((v) => backend.dataRow([v])),
          backend.error("22012", "division by zero"),
          backend.ready("E"),
        );
      },
    });
    try {
      expect(await once(server.port, change({ maxBytes: 1000 }))).toMatchObject({
        ok: false,
        kind: "database",
        code: "22012",
        dispatched: true,
      });
      await server.connections[0]?.closed;
      expect(server.connections[0]?.simple).toEqual([...setup(), "ROLLBACK"]);
    } finally {
      await server.close();
    }
  });

  it("discards rows and never commits when the statement fails late", async () => {
    const server = await peer({
      onStatement(_sql, reply) {
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.rowDescription([["id", 23]]),
          backend.dataRow(["1"]),
          backend.error("22012", "division by zero"),
          backend.ready("E"),
        );
      },
    });
    try {
      const outcome = await once(server.port, change());
      expect(outcome).toEqual({
        ok: false,
        kind: "database",
        code: "22012",
        dispatched: true,
        message: "The statement failed.",
      });
      await server.connections[0]?.closed;
      expect(server.connections[0]?.simple).toEqual([...setup(), "ROLLBACK"]);
    } finally {
      await server.close();
    }
  });

  it("reports a commit only on PostgreSQL's confirmation, and nothing it cannot confirm", async () => {
    const answers: ((reply: Reply) => void)[] = [
      (reply) => reply.destroy(),
      (reply) => reply.send(backend.error("23505", "deferred"), backend.ready("I")),
      (reply) => {
        reply.send(backend.error("57P01", "terminating", "FATAL"));
        reply.destroy();
      },
      (reply) => reply.send(backend.commandComplete("ROLLBACK"), backend.ready("I")),
      (reply) => reply.send(backend.commandComplete("COMMIT"), backend.ready("T")),
    ];
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updated(1)),
      onCommit: (reply, seen) => answers[seen.index]!(reply),
    });
    try {
      const outcomes = [];
      for (const _ of answers) outcomes.push(await once(server.port, change()));
      const unknown = { ok: false, kind: "connection", dispatched: true };
      expect(outcomes).toMatchObject([
        unknown,
        { ok: false, kind: "database", code: "23505", dispatched: true, rolledBack: true },
        unknown,
        { ok: false, kind: "database", dispatched: true, rolledBack: true },
        unknown,
      ]);
      for (const i of [0, 2, 3, 4]) expect(outcomes[i]).not.toHaveProperty("code");
      for (const i of [0, 2, 4]) expect(outcomes[i]).not.toHaveProperty("rolledBack");
    } finally {
      await server.close();
    }
  });

  it("never commits after the statement ended or left the transaction", async () => {
    const replies = [
      ["COMMIT", "I"],
      ["ROLLBACK", "I"],
      ["COMMIT", "T"],
      ["UPDATE 1", "I"],
      ["UPDATE 1", "E"],
    ] as const;
    const server = await peer({
      onStatement(_sql, reply, seen) {
        const [tag, status] = replies[seen.index]!;
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.noData(),
          backend.commandComplete(tag),
          backend.ready(status),
        );
      },
    });
    try {
      const outcomes = [];
      for (const _ of replies) outcomes.push(await once(server.port, change({ sql: "COMMIT" })));
      // The statement's own COMMIT or ROLLBACK, even AND CHAIN, settled it: no second commit.
      for (const outcome of outcomes.slice(0, 3)) expect(outcome).toMatchObject({ ok: true });
      for (const outcome of outcomes.slice(3))
        expect(outcome).toMatchObject({ ok: false, kind: "connection", dispatched: true });
      for (const seen of server.connections) expect(seen.simple).not.toContain("COMMIT");
    } finally {
      await server.close();
    }
  });

  it("rolls back on a stop that arrives before the commit, even when the statement completes", async () => {
    const started = Promise.withResolvers<void>();
    let answer: () => void = () => {};
    const server = await peer({
      finishCancel: true,
      onStatement(_sql, reply) {
        answer = () => reply.send(...updated(1));
        started.resolve();
      },
    });
    const exec = native(target(server.port));
    try {
      const req = change({ timeoutMs: 0 });
      const result = exec.change(req);
      await started.promise;
      expect(await exec.cancel(req)).toEqual({ kind: "sent" });
      answer();
      expect(await result).toMatchObject({
        ok: false,
        kind: "cancelled",
        dispatched: true,
        rolledBack: true,
      });
      expect(server.connections[0]?.simple).toEqual([...setup(0), "ROLLBACK"]);
    } finally {
      await exec.close();
      await server.close();
    }
  });

  it("answers that a stop is too late once the commit is permitted", async () => {
    const committing = Promise.withResolvers<void>();
    let answer: () => void = () => {};
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updated(1)),
      onCommit(reply) {
        answer = () => reply.send(backend.commandComplete("COMMIT"), backend.ready("I"));
        committing.resolve();
      },
    });
    const exec = native(target(server.port));
    try {
      const req = change({ timeoutMs: 8000 });
      const result = exec.change(req);
      await committing.promise;
      expect(await exec.cancel(req)).toEqual({ kind: "committing" });
      answer();
      expect(await result).toMatchObject({ ok: true, affectedRows: 1 });
      expect(server.connections.filter((s) => s.cancel)).toHaveLength(0);
    } finally {
      await exec.close();
      await server.close();
    }
  });

  it("quits without waiting for a silent commit", async () => {
    const committing = Promise.withResolvers<void>();
    const server = await peer({
      onStatement: (_sql, reply) => reply.send(...updated(1)),
      onCommit: () => committing.resolve(),
    });
    const exec = native(target(server.port));
    try {
      const result = exec.change(change({ timeoutMs: 0 }));
      await committing.promise;
      await exec.close();
      expect(await result).toMatchObject({ ok: false, kind: "connection", dispatched: true });
      await server.connections[0]?.closed;
    } finally {
      await server.close();
      await exec.close();
    }
  });

  it.each([0, 100])(
    "bounds a silent commit with auto-stop %i",
    async (timeoutMs) => {
      const server = await peer({
        onStatement: (_sql, reply) => reply.send(...updated(1)),
        onCommit() {},
      });
      const exec = native(target(server.port), undefined, true);
      try {
        expect(await exec.change(change({ timeoutMs }))).toMatchObject({
          ok: false,
          kind: "timeout",
          dispatched: true,
        });
        await server.connections[0]?.closed;
      } finally {
        await server.close();
        await exec.close();
      }
    },
    8000,
  );
});

const disposable = Number(process.env.GATEKEEPER_DISPOSABLE_PG_PORT);
describe.runIf(!!disposable)("disposable PostgreSQL change", () => {
  const schema = `write_${randomUUID().replaceAll("-", "")}`;
  const table = `${schema}.items`;
  const role = `${schema}_other`;
  // Its own login, so role settings here and in the read suite never reach each other's sessions.
  const login = `${schema}_login`;
  const config = { ...target(disposable), user: login, database: "gatekeeper_test" };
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
      CREATE ROLE ${login} LOGIN;
      CREATE SCHEMA ${schema} AUTHORIZATION ${login};
      CREATE TABLE ${table} (id serial PRIMARY KEY, price int);
      CREATE TABLE ${schema}.once (v int UNIQUE DEFERRABLE INITIALLY DEFERRED);
      GRANT ALL ON ALL TABLES IN SCHEMA ${schema} TO ${login};
      GRANT ALL ON ALL SEQUENCES IN SCHEMA ${schema} TO ${login};
    `);
    executor = native(config);
  });
  afterAll(async () => {
    await executor?.close();
    await observer?.query(`DROP SCHEMA ${schema} CASCADE; DROP ROLE ${login}`);
    await observer?.end();
  });
  const reset = () =>
    observer.query(
      `TRUNCATE ${table} RESTART IDENTITY; INSERT INTO ${table} (price) VALUES (10), (10), (20)`,
    );
  const prices = async () =>
    (await observer.query(`SELECT price FROM ${table} ORDER BY id`)).rows.map((r) => r.price);
  const write = (sql: string, extra: Partial<ChangeRequest> = {}) =>
    executor.change(change({ sql, timeoutMs: 5000, ...extra }));

  it("respects every timeout unit without access to pg_settings", async () => {
    const canReadSettings = async () =>
      (
        await observer.query(
          "SELECT has_table_privilege($1, 'pg_catalog.pg_settings', 'SELECT') AS allowed",
          [login],
        )
      ).rows[0].allowed;
    const restore = await canReadSettings();
    if (restore) await observer.query("REVOKE SELECT ON pg_catalog.pg_settings FROM PUBLIC");
    const reference = createPgExecutor(config);
    try {
      expect(await canReadSettings()).toBe(false);
      expect(await executor.probe()).toBe(true);
      for (const roleLimit of ["500ms", "2s", "5min", "1h", "1d", "0"]) {
        await observer.query(`ALTER ROLE ${login} SET statement_timeout='${roleLimit}'`);
        for (const read of [executor, reference]) {
          for (const [timeoutMs, expected] of [
            [0, roleLimit],
            [300_000, ["500ms", "2s"].includes(roleLimit) ? roleLimit : "5min"],
            [250, "250ms"],
            [172_800_000, roleLimit === "0" ? "2d" : roleLimit],
          ] as const) {
            const sql =
              "SELECT current_setting('statement_timeout'), current_setting('transaction_read_only')";
            expect(
              await read.run({ ...change({ sql, timeoutMs }), access: "read" }),
              roleLimit,
            ).toMatchObject({
              ok: true,
              rows: [[expected, "on"]],
            });
          }
        }
      }
      for (const read of [executor, reference]) {
        expect(
          await read.run({
            ...change({ sql: "RELEASE SAVEPOINT gatekeeper_check" }),
            access: "read",
          }),
        ).toMatchObject({ ok: false, dispatched: true, code: "3B001" });
      }
    } finally {
      if (restore) await observer.query("GRANT SELECT ON pg_catalog.pg_settings TO PUBLIC");
      await observer.query(`ALTER ROLE ${login} RESET statement_timeout`);
      await reference.close();
    }
  }, 15_000);

  it.each([
    [300_000, "5min"],
    [0, "0"],
  ] as const)(
    "sets the effective limit of %i ms on reads and writes",
    async (timeoutMs, expected) => {
      await observer.query(`ALTER ROLE ${login} SET statement_timeout='0'`);
      try {
        const sql = "SELECT current_setting('statement_timeout')";
        const receipt = { ok: true, rows: [[expected]] };
        expect(await executor.run({ ...change({ sql, timeoutMs }), access: "read" })).toMatchObject(
          receipt,
        );
        expect(await write(sql, { timeoutMs })).toMatchObject(receipt);
      } finally {
        await observer.query(`ALTER ROLE ${login} RESET statement_timeout`);
      }
    },
  );

  it("only shortens a role's statement timeout, including on changes", async () => {
    await observer.query(`ALTER ROLE ${login} SET statement_timeout='2s'`);
    const reference = createPgExecutor(config);
    try {
      for (const [timeoutMs, expected] of [
        [0, "2s"],
        [60_000, "2s"],
        [500, "500ms"],
      ] as const) {
        const sql = "SELECT current_setting('statement_timeout')";
        for (const read of [executor, reference]) {
          expect(await read.run({ ...change({ sql, timeoutMs }), access: "read" })).toMatchObject({
            ok: true,
            rows: [[expected]],
          });
        }
        expect(await write(sql, { timeoutMs })).toMatchObject({ ok: true, rows: [[expected]] });
      }
      for (const timeoutMs of [0, 60_000]) {
        expect(await write("SELECT pg_sleep(4)", { timeoutMs })).toMatchObject({
          kind: "timeout",
          code: "57014",
          dispatched: true,
        });
      }
    } finally {
      await reference.close();
      await observer.query(`ALTER ROLE ${login} RESET statement_timeout`);
    }
  }, 15000);

  it.each([0, 30_000])(
    "waits for a deferred trigger at commit with auto-stop %i",
    async (timeoutMs) => {
      await reset();
      await observer.query(`
      CREATE OR REPLACE FUNCTION ${schema}.slow_check() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_sleep(6); RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER slow_check AFTER UPDATE ON ${table}
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema}.slow_check()
    `);
      try {
        expect(
          await write(`UPDATE ${table} SET price = 12 WHERE id = 1`, { timeoutMs }),
        ).toMatchObject({ ok: true, affectedRows: 1 });
        expect(await prices()).toEqual([12, 10, 20]);
      } finally {
        await observer.query(`DROP TRIGGER slow_check ON ${table}`);
      }
    },
    15_000,
  );

  it("commits an update and counts changed and returned rows apart", async () => {
    await reset();
    expect(await write(`UPDATE ${table} SET price = 12 WHERE price = 10`)).toEqual({
      ok: true,
      fields: [],
      rows: [],
      truncated: false,
      rowCount: 0,
      affectedRows: 2,
    });
    expect(await prices()).toEqual([12, 12, 20]);
    expect(
      await write(`UPDATE ${table} SET price = 15 WHERE price = 12 RETURNING id`),
    ).toMatchObject({ ok: true, rows: [["1"], ["2"]], rowCount: 2, affectedRows: 2 });
    expect(await write(`UPDATE ${table} SET price = 0 WHERE price < 0`)).toMatchObject({
      ok: true,
      affectedRows: 0,
    });
    expect(
      await write(`INSERT INTO ${table} (price) VALUES (30) RETURNING current_user`),
    ).toMatchObject({
      ok: true,
      rows: [[login]],
      affectedRows: 1,
    });
    expect(await prices()).toEqual([15, 15, 20, 30]);
  });

  it("commits object changes without a count", async () => {
    for (const sql of [
      `CREATE TABLE ${schema}.extra (i int)`,
      `CREATE INDEX extra_i ON ${schema}.extra (i)`,
    ]) {
      const outcome = await write(sql);
      expect(outcome).toMatchObject({ ok: true, rows: [] });
      expect(outcome).not.toHaveProperty("affectedRows");
    }
    expect(
      (await observer.query(`SELECT to_regclass('${schema}.extra_i') IS NOT NULL AS made`)).rows,
    ).toEqual([{ made: true }]);
  });

  it("changes nothing when the statement, its second statement or the commit fails", async () => {
    await reset();
    expect(
      await write(`UPDATE ${table} SET price = price + 1 RETURNING 10 / (id - 2)`),
    ).toMatchObject({ ok: false, kind: "database", code: "22012", dispatched: true });
    expect(
      await write(
        `INSERT INTO ${table} (price) VALUES (1); INSERT INTO ${table} (price) VALUES (2)`,
      ),
    ).toMatchObject({ ok: false, kind: "database", code: "42601", dispatched: true });
    expect(await write(`CREATE INDEX CONCURRENTLY never ON ${table} (price)`)).toMatchObject({
      ok: false,
      kind: "database",
      code: "25001",
    });
    expect(await prices()).toEqual([10, 10, 20]);
    expect(await write(`INSERT INTO ${schema}.once VALUES (1), (1)`)).toMatchObject({
      ok: false,
      kind: "database",
      code: "23505",
      dispatched: true,
      rolledBack: true,
    });
    expect((await observer.query(`SELECT count(*)::int AS n FROM ${schema}.once`)).rows).toEqual([
      { n: 0 },
    ]);
    expect(
      (await observer.query(`SELECT to_regclass('${schema}.never') IS NULL AS absent`)).rows,
    ).toEqual([{ absent: true }]);
  });

  it("leaves transaction control to PostgreSQL and never commits twice", async () => {
    for (const sql of ["COMMIT", "ROLLBACK", "COMMIT AND CHAIN", `SAVEPOINT ${schema}`])
      expect(await write(sql), sql).toMatchObject({ ok: true });
    expect(await write(`PREPARE TRANSACTION '${schema}'`)).toMatchObject({
      ok: false,
      code: "0A000",
    });
    expect(
      (
        await observer.query(
          `SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE gid = '${schema}'`,
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  });

  it("times out or stops before the commit without changing anything", async () => {
    await reset();
    const slow = `UPDATE ${table} SET price = 99 WHERE pg_sleep(1) IS NOT NULL`;
    expect(await write(slow, { timeoutMs: 200 })).toMatchObject({
      ok: false,
      kind: "timeout",
      code: "57014",
      dispatched: true,
    });
    const req = change({ sql: slow, timeoutMs: 0 });
    const result = executor.change(req);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await executor.cancel(req)).toEqual({ kind: "sent" });
    expect(await result).toMatchObject({ ok: false, kind: "cancelled", code: "57014" });
    expect(await prices()).toEqual([10, 10, 20]);
  });

  it("refuses a change when a role default would run it as another identity", async () => {
    await reset();
    // The other role could change the table: only the identity check stops the statement.
    await observer.query(`CREATE ROLE ${role} NOLOGIN; GRANT ${role} TO ${login};
      GRANT ALL ON ALL TABLES IN SCHEMA ${schema} TO ${role}; GRANT USAGE ON SCHEMA ${schema} TO ${role};
      ALTER ROLE ${login} SET role = ${role}`);
    try {
      expect(await write(`UPDATE ${table} SET price = 0`)).toMatchObject({
        ok: false,
        kind: "connection",
        dispatched: false,
      });
    } finally {
      await observer.query(
        `ALTER ROLE ${login} RESET role; DROP OWNED BY ${role}; DROP ROLE ${role}`,
      );
    }
    expect(await prices()).toEqual([10, 10, 20]);
  });
});
