import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Executor } from "../../../executor/src/contract.ts";
import { type Fake, rowsReply, startFake } from "../../../executor/src/fake-peer.ts";
import { createPgExecutor } from "../../../executor/src/pg.ts";
import { capResult } from "../../../ui/src/result";
import { BrokerClient } from "../net/broker";
import type { HostExecution, HostStorage } from "./contract";
import { type ReservedExecution, type Runner, reservedExecution } from "./execution";

const { runQuery } = vi.hoisted(() => ({ runQuery: vi.fn() }));
vi.mock("@beekeeperstudio/plugin", () => ({
  runQuery,
  appStorage: { getItem: vi.fn(async () => null), setItem: vi.fn() },
}));

// The reservation bookkeeping is shared: every host that supplies a runner gets the same rules.
// The suite drives each host through its real broker client over a stubbed broker, and reads
// what reached the database.

interface HostUnder {
  broker: Pick<BrokerClient, "pending" | "inflight" | "renew">;
  execution: HostExecution;
  // The approved statements that reached the database, in order, without any stop tag.
  sent(): string[];
  close?(): Promise<void>;
}

const T0 = 1_000_000_000_000;
const LEASE_MS = 30_000;

// The broker's side of the dialogue: what it delivers, reserves, renews and withdraws.
const broker = {
  pending: null as unknown,
  inflight: [] as unknown[],
  leaseExpiresAt: 0,
  renewTo: 0,
  withdraws: true,
  attempts: 0,
  calls: [] as { path: string; body: unknown }[],
};

function answer(status: number, body?: unknown) {
  return { ok: status < 300, status, headers: new Headers(), json: async () => body };
}

function stubBroker() {
  Object.assign(broker, {
    pending: null,
    inflight: [],
    leaseExpiresAt: T0 + LEASE_MS,
    renewTo: T0 + LEASE_MS,
    withdraws: true,
    attempts: 0,
    calls: [],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      broker.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      switch (path) {
        case "/host/lease":
          return answer(200, { held: true, generation: 1, expiresAt: T0 + 3_600_000 });
        case "/pending":
          return broker.pending ? answer(200, broker.pending) : answer(204);
        case "/inflight":
          return answer(200, { inflight: broker.inflight });
        case "/executing":
          return answer(200, {
            attemptId: `attempt_${String(++broker.attempts).padStart(12, "0")}`,
            leaseExpiresAt: broker.leaseExpiresAt,
          });
        case "/lease/renew":
          return answer(200, { leaseExpiresAt: broker.renewTo });
        case "/execution/withdraw":
          return broker.withdraws ? answer(200, { ok: true }) : answer(409, { code: "LEASE" });
        default:
          return answer(404, {});
      }
    }),
  );
}

const reached = (path: string) => broker.calls.filter((c) => c.path === path);

async function beekeeperHost(): Promise<HostUnder> {
  // A fresh module per test: the shipped host keeps its bookkeeping in module state.
  vi.resetModules();
  const { host } = await import("./beekeeper");
  runQuery.mockReset();
  runQuery.mockResolvedValue({ results: [{ rows: [{ n: 1 }], fields: [{ name: "n" }] }] });
  return {
    broker: host.broker,
    execution: host.execution,
    sent: () =>
      runQuery.mock.calls.map(([sql]) => String(sql).replace(/^\/\* gatekeeper [^*]* \*\/ /, "")),
  };
}

// What a host on the reference executor supplies: the attempt's own id, text and deadline go to
// the executor, which checks the deadline again where it dispatches.
function executorRunner(executor: Executor, maxRows: number): Runner {
  return {
    prepare:
      ({ attemptId, sql, deadline }) =>
      async () => {
        const outcome = await executor.run({
          attemptId,
          sql,
          access: "read",
          deadline,
          timeoutMs: 5_000,
          maxRows,
          maxBytes: 1_000_000,
        });
        if (!outcome.ok) throw new Error(outcome.message);
        const fields = outcome.fields.map(({ name }) => ({ name }));
        return {
          fields,
          rows: outcome.rows.map((row) =>
            Object.fromEntries(fields.map((f, i) => [f.name, row[i]])),
          ),
          truncated: outcome.truncated,
        };
      },
    stop: ({ attemptId }) => executor.cancel({ attemptId }),
  };
}

async function executorHost(maxRows = 1_000): Promise<HostUnder> {
  // Two rows for every statement, so a cap of one cuts the result.
  const peer: Fake = await startFake({
    onStatement: (_sql, reply) => reply.send(...rowsReply([["value", 25]], [["1"], ["2"]])),
  });
  const executor = createPgExecutor({
    host: "127.0.0.1",
    port: peer.port,
    database: "app",
    user: "agent",
    password: "",
    tls: { mode: "disable" },
    connectTimeoutMs: 2_000,
  });
  const memory = new Map<string, unknown>();
  const storage: HostStorage = {
    get: async <T>({ key }: { key: string }) => (memory.get(key) as T | undefined) ?? null,
    set: async ({ key, value }) => {
      memory.set(key, value);
    },
  };
  let execution: ReservedExecution | undefined;
  const client = new BrokerClient({
    baseUrl: "http://127.0.0.1:1",
    tokenKey: "gatekeeper.token",
    storage,
    open: async () => {},
    delivered: (proposal) => execution?.remember(proposal),
    renewed: (renewal) => execution?.renewed(renewal),
    pairing: "none",
  });
  execution = reservedExecution({ broker: client, runner: executorRunner(executor, maxRows) });
  return {
    broker: client,
    execution,
    sent: () => peer.connections.flatMap((c) => c.parsed),
    close: async () => {
      await executor.close();
      await peer.close();
    },
  };
}

const proposal = (id: string, sql: string, expiresAt = T0 + 600_000) => ({
  id,
  sql,
  leaseId: `lease_${id}`,
  leaseExpiresAt: T0 + LEASE_MS,
  expiresAt,
});
const A = proposal("req_00000000000a", "select 'a'");
const B = proposal("req_00000000000b", "select 'b'");
const classified = (p: typeof A, sql = p.sql) => ({ requestId: p.id, leaseId: p.leaseId, sql });

async function committed(host: HostUnder, p = A): Promise<string> {
  broker.pending = p;
  await host.broker.pending("scope", []);
  const commit = await host.execution.commit(classified(p));
  if (!commit.ok) throw new Error(`commit refused for ${p.id}`);
  return commit.attemptId;
}

const hosts: [string, () => Promise<HostUnder>][] = [
  ["the Beekeeper host", beekeeperHost],
  ["a host on the reference executor", executorHost],
];

describe.each(hosts)("the reservation bookkeeping of %s", (_name, create) => {
  let host: HostUnder;
  beforeEach(async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    stubBroker();
    host = await create();
  });
  afterEach(async () => {
    await host.close?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("delivery", () => {
    it("runs the exact text the broker delivered, from pending and from inflight", async () => {
      broker.pending = A;
      broker.inflight = [B];
      await host.broker.pending("scope", []);
      await host.broker.inflight("scope");
      for (const p of [A, B]) {
        const commit = await host.execution.commit(classified(p));
        if (!commit.ok) throw new Error(`commit refused for ${p.id}`);
        const result = await host.execution.run({ attemptId: commit.attemptId, stoppable: false });
        expect(result.rows.length).toBeGreaterThan(0);
      }
      expect(host.sent()).toEqual([A.sql, B.sql]);
    });

    it("refuses a request it never received, or a text the gate did not classify", async () => {
      expect(await host.execution.commit(classified(A))).toEqual({ ok: false });
      broker.pending = A;
      await host.broker.pending("scope", []);
      expect(await host.execution.commit(classified(A, "select 'other'"))).toEqual({ ok: false });
      expect(reached("/executing")).toHaveLength(0);
      expect(host.sent()).toEqual([]);
    });

    it("holds the latest delivery, which outlives a run reserved on an earlier one", async () => {
      const attemptId = await committed(host);
      await host.broker.pending("scope", []);
      await host.execution.run({ attemptId, stoppable: false });
      expect((await host.execution.commit(classified(A))).ok).toBe(true);
      broker.pending = { ...A, sql: "select 'newer'" };
      await host.broker.pending("scope", []);
      expect(await host.execution.commit(classified(A))).toEqual({ ok: false });
    });
  });

  describe("deadline", () => {
    it("sends nothing once the lease it was reserved under ended, and stays withdrawable", async () => {
      const attemptId = await committed(host);
      vi.setSystemTime(T0 + LEASE_MS);
      await expect(host.execution.run({ attemptId, stoppable: false })).rejects.toThrow(
        "Unknown execution attempt",
      );
      expect(await host.execution.withdraw({ attemptId })).toBe(true);
      expect(host.sent()).toEqual([]);
    });
  });

  describe("renewal", () => {
    it("moves the deadline with a renewal the broker acknowledged after the reservation", async () => {
      const attemptId = await committed(host);
      broker.renewTo = T0 + 45_000;
      await host.broker.renew(A.id, A.leaseId);
      vi.setSystemTime(T0 + 40_000);
      await host.execution.run({ attemptId, stoppable: false });
      expect(host.sent()).toEqual([A.sql]);
    });

    it("keeps a renewal answered before the reservation, and never moves back", async () => {
      broker.pending = A;
      await host.broker.pending("scope", []);
      broker.renewTo = T0 + 45_000;
      await host.broker.renew(A.id, A.leaseId);
      const commit = await host.execution.commit(classified(A));
      if (!commit.ok) throw new Error("commit refused");
      broker.renewTo = T0 + 31_000;
      await host.broker.renew(A.id, A.leaseId);
      vi.setSystemTime(T0 + 40_000);
      await host.execution.run({ attemptId: commit.attemptId, stoppable: false });
      expect(host.sent()).toEqual([A.sql]);
    });

    it("never past the proposal's own expiry", async () => {
      const attemptId = await committed(host, { ...A, expiresAt: T0 + 35_000 });
      broker.renewTo = T0 + 45_000;
      await host.broker.renew(A.id, A.leaseId);
      vi.setSystemTime(T0 + 35_000);
      await expect(host.execution.run({ attemptId, stoppable: false })).rejects.toThrow();
      expect(host.sent()).toEqual([]);
    });
  });

  describe("single use", () => {
    it("runs an attempt once, even when two runs start together", async () => {
      const attemptId = await committed(host);
      const first = host.execution.run({ attemptId, stoppable: false });
      const second = host.execution.run({ attemptId, stoppable: false });
      await expect(second).rejects.toThrow("Unknown execution attempt");
      await first;
      await expect(host.execution.run({ attemptId, stoppable: false })).rejects.toThrow();
      expect(await host.execution.stop({ attemptId })).toEqual({ kind: "notFound" });
      // The delivery went with the run: the request cannot be committed again.
      expect(await host.execution.commit(classified(A))).toEqual({ ok: false });
      expect(host.sent()).toEqual([A.sql]);
    });
  });

  describe("withdrawal", () => {
    it("revokes the attempt even when the broker refuses, naming it to the broker", async () => {
      const attemptId = await committed(host);
      broker.withdraws = false;
      expect(await host.execution.withdraw({ attemptId })).toBe(false);
      await expect(host.execution.run({ attemptId, stoppable: false })).rejects.toThrow();
      expect(reached("/execution/withdraw").map((c) => c.body)).toEqual([
        { id: A.id, leaseId: A.leaseId, attemptId },
      ]);
      expect(host.sent()).toEqual([]);
      // Withdrawn, the request waits for a later decision.
      expect((await host.execution.commit(classified(A))).ok).toBe(true);
    });
  });
});

describe("a host on the reference executor that stops at its row cap", () => {
  let host: HostUnder;
  beforeEach(async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    stubBroker();
    host = await executorHost(1);
  });
  afterEach(async () => {
    await host.close?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hands the core a cut result, which reaches the agent with no total", async () => {
    const attemptId = await committed(host);
    const result = await host.execution.run({ attemptId, stoppable: false });
    expect(result).toMatchObject({ rows: [{ value: "1" }], truncated: true });
    const forAgent = capResult(result.rows, result.fields, undefined, undefined, undefined, true);
    expect(forAgent).toMatchObject({ rowCount: null, truncated: true });
  });
});
