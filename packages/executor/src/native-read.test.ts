import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunOutcome, RunRequest } from "./contract.ts";
import { backend, type FakeOptions, rowsReply, startFake } from "./fake-peer.ts";

const binary = fileURLToPath(
  new URL("../../app/src-tauri/target/debug/examples/conformance", import.meta.url),
);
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
  const process = spawn(binary, [], {
    env: { PGHOST: "ignored.invalid", PGOPTIONS: "-c application_name=ignored" },
  });
  const done = once(process, "close");
  let output = "";
  process.stdout.on("data", (chunk) => {
    output += chunk;
  });
  process.stderr.resume();
  const secret = randomUUID();
  process.stdin.end(
    JSON.stringify({
      connection: {
        fields: {
          name: "",
          host: "127.0.0.1",
          port,
          user: "reader",
          database: "ledger",
          tls: "disable",
          role: "",
        },
        password: secret,
      },
      request: req,
      lease,
    }),
  );
  const [code] = await done;
  expect(code).toBe(0);
  expect(output.includes(secret)).toBe(false);
  return JSON.parse(output);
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
});
