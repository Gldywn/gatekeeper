import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Executor, ExecutorConfig, RunOutcome, RunRequest } from "./contract.ts";
import {
  backend,
  type Certificates,
  type Fake,
  type FakeOptions,
  makeCertificates,
  rowsReply,
  type Seen,
  startFake,
  statementLimit,
} from "./fake-peer.ts";
import { createPgExecutor } from "./pg.ts";

const PRELUDE = `BEGIN TRANSACTION READ ONLY; ${statementLimit(5000)}`;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let nextId = 0;
const request = (sql = "select 'value'", extra: Partial<RunRequest> = {}): RunRequest => ({
  attemptId: `attempt-${++nextId}`,
  sql,
  access: "read",
  deadline: Date.now() + 10_000,
  timeoutMs: 5_000,
  maxRows: 100,
  maxBytes: 1_000_000,
  ...extra,
});

const open: (Fake | Executor)[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((item) => item.close()));
});

async function fake(options?: FakeOptions) {
  const peer = await startFake(options);
  open.push(peer);
  return peer;
}

function executor(port: number, extra: Partial<ExecutorConfig> = {}) {
  const created = createPgExecutor({
    host: "127.0.0.1",
    port,
    database: "app",
    user: "agent",
    password: "secret",
    tls: { mode: "disable" },
    connectTimeoutMs: 2_000,
    ...extra,
  });
  open.push(created);
  return created;
}

const failed = (outcome: RunOutcome) => {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`);
  return outcome;
};

describe("configuration", () => {
  const valid: ExecutorConfig = {
    host: "127.0.0.1",
    port: 5432,
    database: "app",
    user: "agent",
    password: "",
    tls: { mode: "disable" },
    connectTimeoutMs: 1_000,
  };
  const invalid: Partial<Record<keyof ExecutorConfig, unknown>>[] = [
    { host: "" },
    { host: "/var/run/postgresql" },
    { port: 0 },
    { port: 65_536 },
    { port: 5432.5 },
    { database: "" },
    { user: "" },
    { password: "a\u0000b" },
    { password: undefined },
    { connectTimeoutMs: 0 },
    { connectTimeoutMs: 2 ** 31 },
    { tls: { mode: "require" } },
    { tls: { mode: "verify-full", ca: "" } },
    { applicationName: "" },
  ];

  it.each(invalid)("refuses %o when the executor is created", (change) => {
    expect(() => createPgExecutor({ ...valid, ...change } as ExecutorConfig)).toThrow(TypeError);
  });

  it("accepts an empty password", () => {
    expect(() => createPgExecutor(valid)).not.toThrow();
  });
});

describe("the session", () => {
  it("sends only the configured startup values and the configured password", async () => {
    const peer = await fake();
    expect(await executor(peer.port).run(request())).toMatchObject({ ok: true });
    expect(peer.connections[0]!.startup).toEqual({
      user: "agent",
      database: "app",
      application_name: "gatekeeper",
      options: "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=5000",
      replication: "false",
      client_encoding: "UTF8",
    });
    expect(peer.connections[0]!.password).toBe("secret");
  });

  it("sends an empty password as it is", async () => {
    const peer = await fake();
    await executor(peer.port, { password: "" }).run(request());
    expect(peer.connections[0]!.password).toBe("");
  });

  it("sends the approved text once, unchanged, inside a read-only transaction it rolls back", async () => {
    const peer = await fake();
    const sql = "select 'a;b' -- trailing;";
    expect(await executor(peer.port).run(request(sql))).toEqual({
      ok: true,
      fields: [{ name: "value", typeOid: 25 }],
      rows: [["1"]],
      truncated: false,
    });
    // After the statement, only ROLLBACK and Terminate.
    expect(peer.connections[0]!.messages).toEqual([
      `Q:${PRELUDE}`,
      `P:${sql}`,
      "B",
      "D",
      "E",
      "S",
      "Q:ROLLBACK",
      "X",
    ]);
  });

  it("rolls back and closes the same way after a database error", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(backend.error("25006", "read-only transaction"), backend.ready("E")),
    });
    expect(await executor(peer.port).run(request("insert into t values (1)"))).toEqual({
      ok: false,
      kind: "database",
      message: "read-only transaction",
      code: "25006",
      dispatched: true,
    });
    expect(peer.connections[0]!.messages).toEqual([
      `Q:${PRELUDE}`,
      "P:insert into t values (1)",
      "B",
      "D",
      "E",
      "S",
      "Q:ROLLBACK",
      "X",
    ]);
  });

  it("reads each request field once, and runs what it checked", async () => {
    const peer = await fake();
    const reads = new Map<string, number>();
    const values: Record<string, unknown> = { ...request() };
    const tricky = {} as RunRequest;
    for (const [field, value] of Object.entries(values)) {
      Object.defineProperty(tricky, field, {
        enumerable: true,
        get: () => {
          reads.set(field, (reads.get(field) ?? 0) + 1);
          // A second read would see a value the check never saw.
          return reads.get(field) === 1 ? value : "1; drop table users";
        },
      });
    }
    expect(await executor(peer.port).run(tricky)).toMatchObject({ ok: true });
    expect([...reads.values()].every((count) => count === 1)).toBe(true);
    expect(peer.connections[0]!.messages.slice(0, 2)).toEqual([`Q:${PRELUDE}`, "P:select 'value'"]);
  });

  it("fails a statement the server ends without completing as out of protocol", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(backend.parseComplete(), backend.bindComplete(), backend.ready("T")),
    });
    expect(await executor(peer.port).run(request())).toMatchObject({
      ok: false,
      kind: "connection",
      message: "The server sent an invalid response.",
      dispatched: true,
    });
  });

  it("answers an empty statement with no fields and no rows", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.emptyQuery(),
          backend.ready("T"),
        ),
    });
    expect(await executor(peer.port).run(request("-- nothing"))).toEqual({
      ok: true,
      fields: [],
      rows: [],
      truncated: false,
    });
  });

  it("reads an error that ends the session as a lost connection, whatever its language", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) => {
        reply.send(backend.error("25P03", "Verbindung beendet", "SCHWERWIEGEND"));
        reply.destroy();
      },
    });
    expect(await executor(peer.port).run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "Verbindung beendet",
      code: "25P03",
      dispatched: true,
    });
  });

  it("refuses a run when reading its request closed the executor", async () => {
    const peer = await fake();
    const run = executor(peer.port);
    const attempt = request();
    const closing = {
      ...attempt,
      get sql() {
        void run.close();
        return attempt.sql;
      },
    };
    expect(await run.run(closing)).toEqual({
      ok: false,
      kind: "refused",
      message: "The executor is closed.",
      dispatched: false,
    });
    expect(peer.connections).toHaveLength(0);
  });

  it("fails a response with two results as out of protocol", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.rowDescription([["value", 25]]),
          backend.dataRow(["1"]),
          backend.commandComplete("SELECT 1"),
          backend.commandComplete("SELECT 1"),
          backend.ready("T"),
        ),
    });
    expect(await executor(peer.port).run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "The server sent an invalid response.",
      dispatched: true,
    });
  });

  it("returns every cell as the server's text, by position", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(
          ...rowsReply(
            [
              ["n", 23],
              ["at", 1184],
              ["n", 16],
            ],
            [["7", "2026-01-02 03:04:05+00", null]],
          ),
        ),
    });
    expect(await executor(peer.port).run(request())).toEqual({
      ok: true,
      fields: [
        { name: "n", typeOid: 23 },
        { name: "at", typeOid: 1184 },
        { name: "n", typeOid: 16 },
      ],
      rows: [["7", "2026-01-02 03:04:05+00", null]],
      truncated: false,
    });
  });

  it("keeps exactly maxRows rows complete and truncates at one more", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) => reply.send(...rowsReply([["n", 23]], [["1"], ["2"], ["3"]])),
    });
    const run = executor(peer.port);
    expect(await run.run(request("select n", { maxRows: 3 }))).toMatchObject({ truncated: false });
    expect(await run.run(request("select n", { maxRows: 2 }))).toEqual({
      ok: true,
      fields: [{ name: "n", typeOid: 23 }],
      rows: [["1"], ["2"]],
      truncated: true,
    });
    // A capped session is closed at once: no ROLLBACK, no Terminate.
    await peer.connections[1]!.closed;
    expect(peer.connections[1]!.messages).toEqual([
      `Q:${PRELUDE}`,
      "P:select n",
      "B",
      "D",
      "E",
      "S",
    ]);
  });

  it("stops at a cap while the server is still sending the result", async () => {
    const peer = await fake({
      finishCancel: true,
      onStatement: (_sql, reply) =>
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.rowDescription([["n", 23]]),
          backend.dataRow(["1"]),
          backend.dataRow(["2"]),
          backend.dataRow(["3"]),
          // The rest of the result never comes.
        ),
    });
    const started = Date.now();
    expect(await executor(peer.port).run(request("select n", { maxRows: 2 }))).toMatchObject({
      rows: [["1"], ["2"]],
      truncated: true,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(peer.connections[1]?.cancel).toEqual({ processID: 4242, secretKey: 1234 });
  });
});

describe("setup failures", () => {
  it("keep the server's own error and SQLSTATE", async () => {
    const peer = await fake({
      beforeAuth: (_seen, reply) => {
        reply.send(backend.error("28P01", "password authentication failed", "FATAL"));
        return false;
      },
    });
    expect(await executor(peer.port).run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "password authentication failed",
      code: "28P01",
      dispatched: false,
    });
  });

  it("never pass on the runtime's text, which names addresses", async () => {
    const gone = await startFake();
    await gone.close();
    expect(await executor(gone.port).run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "The connection failed.",
      dispatched: false,
    });
  });
});

describe("the environment", () => {
  let certificates: Certificates;
  let dir: string;
  beforeAll(async () => {
    certificates = await makeCertificates();
    dir = await mkdtemp(join(tmpdir(), "executor-env-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("cannot change the connection a run uses", async () => {
    const plain = await fake();
    const secure = await fake({ tls: () => certificates.forIp });
    const passfile = join(dir, "pgpass");
    await writeFile(passfile, "*:*:*:*:from-pgpass\n", { mode: 0o600 });
    await writeFile(join(dir, ".pgpass"), "*:*:*:*:from-home-pgpass\n", { mode: 0o600 });
    const caFile = join(dir, "ca.pem");
    await writeFile(caFile, certificates.ca);
    const env = {
      HOME: dir,
      USER: "hostile_user",
      PGHOST: "192.0.2.1",
      PGPORT: "1",
      PGUSER: "hostile_user",
      PGDATABASE: "hostile_db",
      PGPASSWORD: "from-env",
      PGPASSFILE: passfile,
      PGOPTIONS: "-c search_path=hostile",
      PGAPPNAME: "hostile_app",
      PGREPLICATION: "database",
      PGSSLMODE: "disable",
      PGSSLNEGOTIATION: "direct",
      PGCLIENT_ENCODING: "LATIN1",
      PGBINARY: "true",
      PGCONNECT_TIMEOUT: "1",
      NODE_PG_FORCE_NATIVE: "1",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      NODE_EXTRA_CA_CERTS: caFile,
    };
    const probe = fileURLToPath(new URL("./env-probe.ts", import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [probe, JSON.stringify({ plainPort: plain.port, tlsPort: secure.port })],
      { env },
    );
    const outcomes = JSON.parse(stdout) as { plain: RunOutcome; secure: RunOutcome };

    expect(outcomes.plain).toMatchObject({ ok: true, rows: [["1"]] });
    expect(plain.connections[0]!.startup).toEqual({
      user: "probe_user",
      database: "probe_db",
      application_name: "gatekeeper",
      options: "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=5000",
      replication: "false",
      client_encoding: "UTF8",
    });
    expect(plain.connections[0]!.password).toBe("probe-secret");

    // Signed by a CA only NODE_EXTRA_CA_CERTS names: the executor's own roots refuse it.
    expect(outcomes.secure).toMatchObject({ ok: false, kind: "connection", dispatched: false });
    expect(secure.connections[0]!.sslRequested).toBe(true);
    expect(secure.connections[0]!.startup).toBeUndefined();
  });
});

describe("TLS", () => {
  let certificates: Certificates;
  beforeAll(async () => {
    certificates = await makeCertificates();
  });

  it("checks an address against the certificate's IP, with no SNI", async () => {
    const peer = await fake({ tls: () => certificates.forIp });
    const run = executor(peer.port, { tls: { mode: "verify-full", ca: certificates.ca } });
    expect(await run.run(request())).toMatchObject({ ok: true });
    expect(peer.connections[0]).toMatchObject({ tls: true, servername: false });
  });

  it("sends a DNS name as SNI and checks it", async () => {
    const peer = await fake({ tls: () => certificates.forName });
    const run = executor(peer.port, {
      host: "localhost",
      tls: { mode: "verify-full", ca: certificates.ca },
    });
    expect(await run.run(request())).toMatchObject({ ok: true });
    expect(peer.connections[0]).toMatchObject({ tls: true, servername: "localhost" });
  });

  it("refuses a certificate for another name from the trusted CA", async () => {
    const peer = await fake({ tls: () => certificates.forIp });
    const run = executor(peer.port, {
      host: "localhost",
      tls: { mode: "verify-full", ca: certificates.ca },
    });
    // The executor's own text: the runtime's would name the certificate and the address.
    expect(await run.run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "The connection failed.",
      dispatched: false,
    });
    expect(peer.connections[0]!.startup).toBeUndefined();
  });

  it("refuses a certificate from another CA", async () => {
    const peer = await fake({ tls: () => certificates.forIp });
    const run = executor(peer.port, { tls: { mode: "verify-full", ca: certificates.otherCa } });
    expect(failed(await run.run(request())).kind).toBe("connection");
    expect(peer.connections[0]!.startup).toBeUndefined();
  });

  it("never falls back to plaintext when the server declines TLS", async () => {
    const peer = await fake();
    const run = executor(peer.port, { tls: { mode: "verify-full", ca: certificates.ca } });
    expect(failed(await run.run(request())).kind).toBe("connection");
    expect(peer.connections[0]).toMatchObject({ sslRequested: true, tls: false });
    expect(peer.connections[0]!.startup).toBeUndefined();
  });
});

describe("cancel", () => {
  let certificates: Certificates;
  beforeAll(async () => {
    certificates = await makeCertificates();
  });

  // A statement the fake holds until the test releases it or a CancelRequest arrives.
  function held(options: FakeOptions = {}) {
    const arrived = deferred<Seen>();
    const release = deferred<Buffer[]>();
    return {
      arrived: arrived.promise,
      release: release.resolve,
      options: {
        ...options,
        onCancel: () =>
          release.resolve([backend.error("57014", "canceling statement"), backend.ready("E")]),
        onStatement: async (_sql, reply, seen) => {
          arrived.resolve(seen);
          reply.send(...(await release.promise));
        },
      } satisfies FakeOptions,
    };
  }

  it("sends the CancelRequest inside TLS, with the session's own key", async () => {
    const statement = held({
      tls: () => certificates.forIp,
      backendKey: { processID: 31337, secretKey: -1_234_567_890 },
    });
    const peer = await fake(statement.options);
    const run = executor(peer.port, { tls: { mode: "verify-full", ca: certificates.ca } });
    const attempt = request("select pg_sleep(60)");
    const outcome = run.run(attempt);
    await statement.arrived;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "sent" });
    expect(await outcome).toEqual({
      ok: false,
      kind: "cancelled",
      message: "The run was stopped.",
      code: "57014",
      dispatched: true,
    });
    const cancel = peer.connections[1]!;
    expect(cancel).toMatchObject({ sslRequested: true, tls: true });
    expect(cancel.cancel).toEqual({ processID: 31337, secretKey: -1_234_567_890 });
    // Settled by the server's answer: the run rolled back on its own session.
    expect(peer.connections[0]!.simple).toEqual([PRELUDE, "ROLLBACK"]);
  });

  it("sends it in plaintext when TLS is disabled", async () => {
    const statement = held();
    const peer = await fake(statement.options);
    const run = executor(peer.port);
    const attempt = request();
    const outcome = run.run(attempt);
    await statement.arrived;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "sent" });
    expect(failed(await outcome).kind).toBe("cancelled");
    expect(peer.connections[1]).toMatchObject({
      sslRequested: false,
      cancel: { processID: 4242, secretKey: 1234 },
    });
  });

  it("keeps the key from a server whose certificate does not match", async () => {
    const statement = held({
      tls: (index) => (index === 0 ? certificates.forIp : certificates.forName),
    });
    const peer = await fake(statement.options);
    const run = executor(peer.port, { tls: { mode: "verify-full", ca: certificates.ca } });
    const attempt = request();
    const outcome = run.run(attempt);
    await statement.arrived;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({
      kind: "error",
      message: "The stop request could not be sent.",
    });
    expect(peer.connections[1]!.cancel).toBeUndefined();
    statement.release(rowsReply([["value", 25]], [["1"]]));
    // A failed stop is not a stop: the run completes.
    expect(await outcome).toMatchObject({ ok: true, rows: [["1"]] });
  });

  it.each(["close", "stall"] as const)(
    "settles a cancel whose server would %s before answering TLS, and close() after it",
    async (behaviour) => {
      const statement = held({
        tls: (index) => (index === 0 ? certificates.forIp : behaviour),
      });
      const peer = await fake(statement.options);
      const run = executor(peer.port, {
        connectTimeoutMs: 300,
        tls: { mode: "verify-full", ca: certificates.ca },
      });
      const attempt = request();
      const outcome = run.run(attempt);
      await statement.arrived;
      expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({
        kind: "error",
        message: "The stop request could not be sent.",
      });
      // The failed cancel did not mark the run: a later interruption is not a stop.
      statement.release([backend.error("57014", "canceling statement"), backend.ready("E")]);
      expect(await outcome).toMatchObject({ ok: false, kind: "timeout", code: "57014" });
      await run.close();
    },
  );

  // Holds the completion callback of the cancel request's write; its bytes still leave at once.
  // Loopback alone cannot order the server's answer against that callback.
  function holdCancelWrite() {
    const proto = net.Socket.prototype as unknown as { write: (...args: unknown[]) => boolean };
    const own = Object.hasOwn(proto, "write");
    const original = proto.write;
    const completion = deferred<Error | undefined>();
    proto.write = function (this: net.Socket, chunk: unknown, ...rest: unknown[]) {
      const isCancel =
        Buffer.isBuffer(chunk) && chunk.length === 16 && chunk.readInt32BE(4) === 80877102;
      if (!isCancel) return original.call(this, chunk, ...rest);
      const callback = rest.find((item) => typeof item === "function") as
        | ((error?: Error) => void)
        | undefined;
      // A real write error goes through; the injected one only replaces a successful write.
      return original.call(this, chunk, (written?: Error | null) => {
        void completion.promise.then((injected) => callback?.(written ?? injected));
      });
    };
    return {
      complete: (error?: Error) => completion.resolve(error),
      restore: () => {
        if (own) proto.write = original;
        else delete (proto as { write?: unknown }).write;
      },
    };
  }

  const interrupted = [backend.error("57014", "canceling statement"), backend.ready("E")];

  it("names a stop the server answers before the cancel's write completes", async () => {
    const write = holdCancelWrite();
    try {
      const statement = held();
      const answered = deferred();
      const peer = await fake({
        ...statement.options,
        onCancel: () => {
          statement.release(interrupted);
          answered.resolve();
        },
      });
      const run = executor(peer.port);
      const attempt = request();
      let settled = false;
      const outcome = run.run(attempt).finally(() => {
        settled = true;
      });
      await statement.arrived;
      const cancel = run.cancel({ attemptId: attempt.attemptId });
      await answered.promise;
      await new Promise((done) => setTimeout(done, 50));
      // The run has its 57014 and waits for the write before naming it.
      expect(settled).toBe(false);
      write.complete();
      expect(await cancel).toEqual({ kind: "sent" });
      expect(await outcome).toMatchObject({ ok: false, kind: "cancelled", code: "57014" });
    } finally {
      write.restore();
    }
  });

  it("names a stop whose write completed before the server answers", async () => {
    const statement = held();
    const peer = await fake({ ...statement.options, onCancel: () => {} });
    const run = executor(peer.port);
    const attempt = request();
    const outcome = run.run(attempt);
    await statement.arrived;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "sent" });
    statement.release(interrupted);
    expect(await outcome).toMatchObject({ ok: false, kind: "cancelled", code: "57014" });
  });

  it("leaves the run unmarked when the cancel's write fails", async () => {
    const write = holdCancelWrite();
    try {
      const statement = held();
      const peer = await fake({ ...statement.options, onCancel: () => {} });
      const run = executor(peer.port);
      const attempt = request();
      const outcome = run.run(attempt);
      await statement.arrived;
      const cancel = run.cancel({ attemptId: attempt.attemptId });
      write.complete(new Error("write failed"));
      expect(await cancel).toMatchObject({ kind: "error" });
      statement.release(interrupted);
      expect(await outcome).toMatchObject({ ok: false, kind: "timeout", code: "57014" });
    } finally {
      write.restore();
    }
  });

  it("ends an unconfirmed stop even without auto-stop", async () => {
    const write = holdCancelWrite();
    try {
      const statement = held();
      const peer = await fake({ ...statement.options, onCancel: () => {} });
      const run = executor(peer.port, { connectTimeoutMs: 300 });
      const attempt = request("select 1", { timeoutMs: 0 });
      const outcome = run.run(attempt);
      await statement.arrived;
      expect(await run.cancel(attempt)).toMatchObject({ kind: "error" });
      expect(await outcome).toMatchObject({ kind: "connection", dispatched: true });
      await peer.connections[0]!.closed;
    } finally {
      write.restore();
    }
  }, 6000);

  it("ignores a write that completes after the cancel's deadline", async () => {
    const write = holdCancelWrite();
    try {
      const statement = held();
      const peer = await fake({ ...statement.options, onCancel: () => {} });
      const run = executor(peer.port, { connectTimeoutMs: 300 });
      const attempt = request();
      const outcome = run.run(attempt);
      await statement.arrived;
      expect(await run.cancel({ attemptId: attempt.attemptId })).toMatchObject({ kind: "error" });
      write.complete();
      statement.release(interrupted);
      expect(await outcome).toMatchObject({ ok: false, kind: "timeout", code: "57014" });
    } finally {
      write.restore();
    }
  });

  it("joins a second cancel to the one in flight", async () => {
    const statement = held();
    const peer = await fake(statement.options);
    const run = executor(peer.port);
    const attempt = request();
    const outcome = run.run(attempt);
    await statement.arrived;
    const both = await Promise.all([
      run.cancel({ attemptId: attempt.attemptId }),
      run.cancel({ attemptId: attempt.attemptId }),
    ]);
    expect(both).toEqual([{ kind: "sent" }, { kind: "sent" }]);
    expect(await outcome).toMatchObject({ kind: "cancelled" });
    expect(peer.connections.filter((seen) => seen.cancel)).toHaveLength(1);
  });

  it("stops a run still in setup, with nothing sent", async () => {
    const authenticating = deferred();
    const peer = await fake({ beforeAuth: () => authenticating.resolve() });
    const run = executor(peer.port);
    const attempt = request();
    const outcome = run.run(attempt);
    await authenticating.promise;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "sent" });
    expect(await outcome).toMatchObject({ ok: false, kind: "cancelled", dispatched: false });
    expect(peer.connections[0]!.parsed).toEqual([]);
  });

  it("answers notFound for an unknown attempt and for one that ended", async () => {
    const peer = await fake();
    const run = executor(peer.port);
    expect(await run.cancel({ attemptId: "never-started" })).toEqual({ kind: "notFound" });
    const attempt = request();
    await run.run(attempt);
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "notFound" });
    expect(peer.connections).toHaveLength(1);
  });

  it("answers notFound once the statement is done and cleanup started", async () => {
    const rollingBack = deferred();
    const finish = deferred();
    const peer = await fake({
      onSimple: async (sql, reply) => {
        if (sql === "ROLLBACK") {
          rollingBack.resolve();
          await finish.promise;
        }
        reply.send(backend.commandComplete("OK"), backend.ready(sql === "ROLLBACK" ? "I" : "T"));
      },
    });
    const run = executor(peer.port);
    const attempt = request();
    const outcome = run.run(attempt);
    await rollingBack.promise;
    expect(await run.cancel({ attemptId: attempt.attemptId })).toEqual({ kind: "notFound" });
    finish.resolve();
    expect(await outcome).toMatchObject({ ok: true });
    expect(peer.connections).toHaveLength(1);
  });
});

describe("attempts and deadlines", () => {
  it("refuses a deadline that passes during setup, with nothing sent", async () => {
    const peer = await fake({ beforeAuth: () => new Promise((done) => setTimeout(done, 150)) });
    const outcome = await executor(peer.port).run(
      request("select 1", { deadline: Date.now() + 50 }),
    );
    expect(outcome).toMatchObject({ ok: false, kind: "refused", dispatched: false });
    expect(peer.connections[0]!.parsed).toEqual([]);
  });

  it("runs an attempt once", async () => {
    const peer = await fake();
    const run = executor(peer.port);
    const attempt = request();
    expect(await run.run(attempt)).toMatchObject({ ok: true });
    expect(await run.run(attempt)).toMatchObject({ ok: false, kind: "refused", dispatched: false });
    expect(peer.connections).toHaveLength(1);
  });

  it("refuses the same attempt while it is still connecting", async () => {
    const proceed = deferred();
    const peer = await fake({ beforeAuth: () => proceed.promise });
    const run = executor(peer.port);
    const attempt = request();
    const first = run.run(attempt);
    expect(await run.run(attempt)).toMatchObject({ ok: false, kind: "refused" });
    proceed.resolve();
    expect(await first).toMatchObject({ ok: true });
    expect(peer.connections).toHaveLength(1);
  });

  const invalid: Partial<Record<keyof RunRequest, unknown>>[] = [
    { sql: "" },
    { sql: "select 1\u0000; drop table users" },
    { sql: "select '\ud800'" },
    { access: "write" },
    { deadline: Number.NaN },
    { timeoutMs: -1 },
    { timeoutMs: 2 ** 31 },
    { maxRows: 0 },
    { maxBytes: 1.5 },
    { attemptId: "" },
  ];

  it.each(invalid)("refuses %o before connecting, without using the attempt", async (change) => {
    const peer = await fake();
    const run = executor(peer.port);
    const attempt = request();
    expect(await run.run({ ...attempt, ...change } as RunRequest)).toMatchObject({
      ok: false,
      kind: "refused",
      dispatched: false,
    });
    expect(peer.connections).toHaveLength(0);
    if (change.attemptId === undefined) {
      expect(await run.run(attempt)).toMatchObject({ ok: true });
    }
  });
});

describe("timers and settled outcomes", () => {
  it("sends no statement limit for Never", async () => {
    const peer = await fake();
    expect(await executor(peer.port).run(request("select 1", { timeoutMs: 0 }))).toMatchObject({
      ok: true,
    });
    expect(peer.connections[0]!.simple).toEqual(["BEGIN TRANSACTION READ ONLY", "ROLLBACK"]);
  });

  it("waits past the setup guard and dispatch deadline when auto-stop is off", async () => {
    const peer = await fake({
      onStatement: async (_sql, reply) => {
        await new Promise((done) => setTimeout(done, 1500));
        reply.send(...rowsReply([["value", 25]], [["1"]]));
      },
    });
    const result = await executor(peer.port, { connectTimeoutMs: 200 }).run(
      request("select 1", { timeoutMs: 0, deadline: Date.now() + 1000 }),
    );
    expect(result).toMatchObject({ ok: true, rows: [["1"]] });
  });

  it("times out a statement the server never answers", async () => {
    const peer = await fake({ onStatement: () => {} });
    const outcome = await executor(peer.port, { connectTimeoutMs: 200 }).run(
      request("select 1", { timeoutMs: 100 }),
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "timeout",
      message: "The statement timed out.",
      dispatched: true,
    });
  });

  it("keeps the code of a server error the guard cut off before ReadyForQuery", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) => reply.send(backend.error("25006", "read-only transaction")),
    });
    const outcome = await executor(peer.port, { connectTimeoutMs: 200 }).run(
      request("select 1", { timeoutMs: 100 }),
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "timeout",
      message: "The statement timed out.",
      code: "25006",
      dispatched: true,
    });
  });

  it("keeps the guard at Node's largest timer delay", async () => {
    const peer = await fake({
      onStatement: async (_sql, reply) => {
        await new Promise((done) => setTimeout(done, 50));
        reply.send(...rowsReply([["value", 25]], [["1"]]));
      },
    });
    const outcome = await executor(peer.port).run(request("select 1", { timeoutMs: 2 ** 31 - 1 }));
    expect(outcome).toMatchObject({ ok: true });
  });

  it("fails a run whose session reports another client encoding", async () => {
    const peer = await fake({
      onStatement: (_sql, reply) =>
        reply.send(
          backend.parseComplete(),
          backend.bindComplete(),
          backend.rowDescription([["value", 25]]),
          backend.dataRow(["é"]),
          backend.commandComplete("SELECT 1"),
          backend.parameterStatus("client_encoding", "LATIN1"),
          backend.ready("T"),
        ),
    });
    expect(await executor(peer.port).run(request())).toEqual({
      ok: false,
      kind: "connection",
      message: "The server changed the client encoding.",
      dispatched: true,
    });
  });

  it("keeps a completed result when the session fails during cleanup", async () => {
    const peer = await fake({
      onSimple: (sql, reply) => {
        if (sql !== "ROLLBACK") {
          return reply.send(backend.commandComplete("OK"), backend.ready("T"));
        }
        reply.send(backend.error("57P01", "terminating connection", "FATAL"));
        reply.destroy();
      },
    });
    expect(await executor(peer.port).run(request())).toMatchObject({ ok: true, rows: [["1"]] });
  });

  it("keeps a completed result when the guard fires during cleanup", async () => {
    const peer = await fake({
      onSimple: (sql, reply) => {
        // The ROLLBACK is never answered.
        if (sql !== "ROLLBACK") reply.send(backend.commandComplete("OK"), backend.ready("T"));
      },
    });
    const outcome = await executor(peer.port, { connectTimeoutMs: 200 }).run(
      request("select 1", { timeoutMs: 100 }),
    );
    expect(outcome).toMatchObject({ ok: true, rows: [["1"]] });
    expect(peer.connections[0]!.messages.at(-1)).toBe("Q:ROLLBACK");
  });

  describe("with pg.defaults.query_timeout set by other code in the process", () => {
    const defaults = createRequire(import.meta.url)("pg/lib/defaults.js") as {
      query_timeout: unknown;
    };
    beforeAll(() => {
      defaults.query_timeout = 4_000;
    });
    afterAll(() => {
      defaults.query_timeout = false;
    });

    it("does not inherit a client deadline for Never", async () => {
      const peer = await fake({
        onStatement: async (_sql, reply) => {
          await new Promise((done) => setTimeout(done, 150));
          reply.send(...rowsReply([["value", 25]], [["1"]]));
        },
      });
      defaults.query_timeout = 50;
      try {
        expect(await executor(peer.port).run(request("select 1", { timeoutMs: 0 }))).toMatchObject({
          ok: true,
          rows: [["1"]],
        });
      } finally {
        defaults.query_timeout = 4000;
      }
    });

    it("still answers a database error at once", async () => {
      const peer = await fake({
        onStatement: (_sql, reply) =>
          reply.send(backend.error("25006", "read-only transaction"), backend.ready("E")),
      });
      const started = Date.now();
      expect(await executor(peer.port).run(request())).toMatchObject({
        ok: false,
        kind: "database",
        code: "25006",
      });
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it("still settles a run and close() when the session is closed", async () => {
      const arrived = deferred();
      const peer = await fake({ onStatement: () => arrived.resolve() });
      const run = executor(peer.port);
      const outcome = run.run(request());
      await arrived.promise;
      await run.close();
      expect(await outcome).toMatchObject({ ok: false, kind: "connection", dispatched: true });
    });
  });
});

describe("close", () => {
  it("refuses a run still in setup", async () => {
    const authenticating = deferred();
    const peer = await fake({ beforeAuth: () => authenticating.resolve() });
    const run = executor(peer.port);
    const outcome = run.run(request());
    await authenticating.promise;
    await run.close();
    expect(await outcome).toMatchObject({ ok: false, kind: "refused", dispatched: false });
    expect(peer.connections[0]!.parsed).toEqual([]);
  });

  it("ends a dispatched run, then refuses new ones, and can be called again", async () => {
    const arrived = deferred();
    const peer = await fake({ onStatement: () => arrived.resolve() });
    const run = executor(peer.port);
    const outcome = run.run(request());
    await arrived.promise;
    await run.close();
    expect(await outcome).toMatchObject({ ok: false, kind: "connection", dispatched: true });
    expect(peer.connections[1]?.cancel).toEqual({ processID: 4242, secretKey: 1234 });
    await run.close();
    expect(await run.run(request())).toMatchObject({ ok: false, kind: "refused" });
  });

  it("keeps the code of a server error it cut off before ReadyForQuery", async () => {
    const arrived = deferred();
    const peer = await fake({
      onStatement: (_sql, reply) => {
        reply.send(backend.error("25006", "read-only transaction"));
        arrived.resolve();
      },
    });
    const run = executor(peer.port);
    const outcome = run.run(request());
    await arrived.promise;
    await new Promise((done) => setTimeout(done, 50));
    await run.close();
    expect(await outcome).toEqual({
      ok: false,
      kind: "connection",
      message: "The executor is closed.",
      code: "25006",
      dispatched: true,
    });
  });
});
