import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RunOutcome, RunRequest } from "./contract.ts";
import { backend, type FakeOptions, rowsReply, startFake } from "./fake-peer.ts";
import { native, nativeFacts } from "./native-adapter.ts";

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
function peer(options: FakeOptions) {
  return startFake({
    onSimple(sql, reply) {
      if (sql === "SELECT CURRENT_USER")
        reply.send(backend.rowDescription([["current_user", 19]]), backend.dataRow(["reader"]));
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
  it.each([
    ["CREATE TABLE must_not_exist (i int)", "25006"],
    ["SELECT 1; SELECT 2", "42601"],
  ])("rejects a misclassified read (%s)", async (sql, code) => {
    expect(Number.isInteger(disposable) && disposable >= 10240 && disposable !== 54329).toBe(true);
    const executor = native(config);
    try {
      expect(await executor.run(request({ sql }))).toMatchObject({
        ok: false,
        dispatched: true,
        code,
      });
    } finally {
      await executor.close();
    }
  });
  it("uses the selected role for the approved statement", async () => {
    expect(Number.isInteger(disposable) && disposable >= 10240 && disposable !== 54329).toBe(true);
    const executor = native(config, undefined, "pg_read_all_data");
    try {
      expect(await executor.run(request({ sql: "SELECT CURRENT_USER" }))).toMatchObject({
        ok: true,
        rows: [["pg_read_all_data"]],
      });
      expect(
        await executor.run(request({ sql: "SELECT SESSION_USER, CURRENT_USER" })),
      ).toMatchObject({
        ok: true,
        rows: [["gatekeeper_test", "pg_read_all_data"]],
      });
    } finally {
      await executor.close();
    }
  });
  it("inspects unqualified names in the original search path", () => {
    expect(Number.isInteger(disposable) && disposable >= 10240 && disposable !== 54329).toBe(true);
    expect(nativeFacts(config, "pg_class")).toMatchObject([
      { name: "pg_class", columns: expect.arrayContaining(["relname"]) },
    ]);
  });
});

describe.runIf(process.env.GATEKEEPER_TEST_NATIVE === "1")("native read", () => {
  it("sends one unchanged extended statement, preserves text and stops on the first excess row", async () => {
    const columns: [string, number][] = [
      ["a", 20],
      ["a", 25],
      ["b", 25],
      ["c", 25],
    ];
    const row = ["9007199254740993", "  é ", "", null];
    const server = await peer({
      onStatement(_sql, reply, seen) {
        const rows =
          seen.index === 0
            ? [row]
            : seen.index === 3
              ? [["x".repeat(200000), "", "", null]]
              : [row, row];
        reply.send(...rowsReply(columns, rows));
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
        "SET LOCAL statement_timeout = 1000",
        "SELECT CURRENT_USER",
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

  it("coalesces Stop on the same backend and waits for a statement outcome", async () => {
    const started = Promise.withResolvers<void>();
    let answer: () => void = () => {};
    let stops = 0;
    const server = await peer({
      finishCancel: true,
      onStatement(_sql, reply) {
        answer = () => reply.send(backend.error("57014", "stopped"), backend.ready("E"));
        started.resolve();
      },
      onCancel() {
        stops++;
      },
    });
    const exec = native(target(server.port));
    try {
      const req = request({ timeoutMs: 10000 });
      const result = exec.run(req);
      await started.promise;
      expect(await exec.run(req)).toMatchObject({ kind: "refused", dispatched: false });
      expect(await Promise.all([exec.cancel(req), exec.cancel(req)])).toEqual([
        { kind: "sent" },
        { kind: "sent" },
      ]);
      expect(stops).toBe(1);
      expect(server.connections[1].cancel).toEqual({ processID: 4242, secretKey: 1234 });
      answer();
      expect(await result).toMatchObject({ kind: "cancelled", dispatched: true, code: "57014" });
      expect(await exec.cancel(req)).toEqual({ kind: "notFound" });
    } finally {
      await exec.close();
      await server.close();
    }
  });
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
        if (sql === "SELECT CURRENT_USER")
          reply.send(backend.rowDescription([["current_user", 19]]), backend.dataRow(["mapped"]));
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
  it("allows another stop and keeps the original timer after a failed cancellation", async () => {
    const started = Promise.withResolvers<void>();
    let answer: () => void = () => {};
    const server = await peer({
      onStatement(_sql, reply) {
        answer = () => reply.send(...rowsReply([["n", 23]], [["1"]]));
        started.resolve();
      },
    });
    const exec = native(target(server.port));
    try {
      const req = request({ timeoutMs: 8000 });
      const result = exec.run(req);
      await started.promise;
      expect(await exec.cancel(req)).toMatchObject({ kind: "error" });
      expect(await exec.cancel(req)).toMatchObject({ kind: "error" });
      expect(server.connections.filter((s) => s.cancel)).toHaveLength(2);
      answer();
      expect(await result).toMatchObject({ ok: true, rows: [["1"]] });
    } finally {
      await exec.close();
      await server.close();
    }
  }, 12000);
});
