import { afterEach, describe, expect, it, vi } from "vitest";

const { runQuery } = vi.hoisted(() => ({ runQuery: vi.fn() }));
vi.mock("@beekeeperstudio/plugin", () => ({
  runQuery,
  appStorage: { getItem: vi.fn(async () => null), setItem: vi.fn() },
}));

import { host as beekeeper } from "./beekeeper";
import { type GatekeeperHost, HOST_OPS } from "./contract";
import { sqlExecution } from "./sql";

function operation(target: GatekeeperHost, op: string): unknown {
  const [group, name] = op.split(".");
  const first = (target as unknown as Record<string, unknown>)[group];
  return name === undefined ? first : (first as Record<string, unknown>)[name];
}

afterEach(() => {
  vi.unstubAllGlobals();
  runQuery.mockReset();
});

describe("both hosts answer every operation of the contract", () => {
  it("Beekeeper", () => {
    for (const op of HOST_OPS) expect(typeof operation(beekeeper, op), op).toBe("function");
    expect(typeof beekeeper.on).toBe("function");
  });

  it("preview", async () => {
    // The preview host reads its scenario from the URL and installs its broker on window.
    vi.stubGlobal("location", new URL("http://127.0.0.1:5199/preview/index.html"));
    vi.stubGlobal("window", {});
    const { host: preview } = await import("../../preview/host");
    for (const op of HOST_OPS) expect(typeof operation(preview, op), op).toBe("function");
    expect(typeof preview.on).toBe("function");
  });
});

describe("the Beekeeper host runs what its broker client delivered", () => {
  const later = Date.now() + 60_000;
  const answer = (body: unknown) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => body,
  });

  it("from pending and from inflight, the exact text, through the SDK", async () => {
    const pending = { id: "req_00000000000a", leaseId: "la", sql: "SELECT 1", expiresAt: later };
    const inflight = { id: "req_00000000000b", leaseId: "lb", sql: "SELECT 2", expiresAt: later };
    let attempts = 0;
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/host/lease")
        ? answer({ held: true, generation: 1, expiresAt: later })
        : url.includes("/pending")
          ? answer(pending)
          : url.includes("/inflight")
            ? answer({ inflight: [inflight] })
            : url.includes("/executing")
              ? answer({ ok: true, attemptId: `attempt_${++attempts}`, leaseExpiresAt: later })
              : { ok: true, status: 200 },
    );
    vi.stubGlobal("fetch", fetchMock);
    runQuery.mockResolvedValue({ results: [{ rows: [{ n: 1 }], fields: [{ name: "n" }] }] });

    await beekeeper.broker.pending("scope", []);
    await beekeeper.broker.inflight("scope");
    for (const p of [pending, inflight]) {
      const commit = await beekeeper.execution.commit({
        requestId: p.id,
        leaseId: p.leaseId,
        sql: p.sql,
      });
      if (!commit.ok) throw new Error(`commit refused for ${p.id}`);
      const rows = await beekeeper.execution.run({ attemptId: commit.attemptId, stoppable: false });
      expect(rows.rows).toEqual([{ n: 1 }]);
    }

    expect(runQuery.mock.calls).toEqual([["SELECT 1"], ["SELECT 2"]]);
    const executing = fetchMock.mock.calls.filter(([url]) => url.endsWith("/executing"));
    expect(executing.map(([, init]) => JSON.parse(String(init?.body)).id)).toEqual([
      pending.id,
      inflight.id,
    ]);
  });
});

describe("a host that can only run SQL", () => {
  const delivered = () => ({
    id: "req_0123456789ab",
    sql: "SELECT 1",
    expiresAt: Date.now() + 60_000,
  });
  // The text the gate classified, built apart from the delivered record.
  const classified = { requestId: "req_0123456789ab", leaseId: "l", sql: "SELECT 1" };

  let reservations = 0;
  // The broker's reservation: a fresh attempt, and the lease deadline as it stood then.
  const reservation = (leaseExpiresAt = Date.now() + 30_000) => ({
    attemptId: `attempt_${++reservations}`,
    leaseExpiresAt,
  });

  function setup() {
    const broker = {
      executing: vi.fn(async () => reservation()),
      withdrawExecution: vi.fn(async () => false),
    };
    const run = vi.fn(async (_sql: string) => ({ results: [{ rows: [{ one: 1 }] }] }));
    return { broker, run, execution: sqlExecution({ broker, run, engine: () => "postgresql" }) };
  }

  it("refuses a request it never received, before any broker or database call", async () => {
    const { broker, run, execution } = setup();
    expect(await execution.commit(classified)).toEqual({ ok: false });
    expect(broker.executing).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  // The broker caps an automatic approval at Read on what the gate declared.
  it.each(["read", "write", "destructive", undefined] as const)(
    "hands the broker the access the gate declared: %s",
    async (access) => {
      const { broker, execution } = setup();
      execution.remember(delivered());
      expect((await execution.commit({ ...classified, access })).ok).toBe(true);
      expect(broker.executing).toHaveBeenCalledWith(
        classified.requestId,
        classified.leaseId,
        undefined,
        undefined,
        undefined,
        access,
      );
    },
  );

  it("refuses a text the gate did not classify, before any broker call", async () => {
    const { broker, run, execution } = setup();
    execution.remember(delivered());
    expect(await execution.commit({ ...classified, sql: "SELECT 2" })).toEqual({ ok: false });
    expect(broker.executing).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("holds the text last delivered: an earlier text is refused, the latest one runs", async () => {
    const { broker, run, execution } = setup();
    execution.remember(delivered());
    execution.remember({ ...delivered(), sql: "SELECT 2" });
    expect(await execution.commit(classified)).toEqual({ ok: false });
    expect(broker.executing).not.toHaveBeenCalled();
    const latest = await execution.commit({ ...classified, sql: "SELECT 2" });
    if (!latest.ok) throw new Error("commit refused");
    await execution.run({ attemptId: latest.attemptId, stoppable: false });
    expect(run.mock.calls).toEqual([["SELECT 2"]]);
  });

  // The core decides on deadlines: its final guard withdraws a request that expired meanwhile.
  it("lets a request past its deadline reach the broker, then forgets it", async () => {
    const { broker, execution } = setup();
    execution.remember({ ...delivered(), expiresAt: Date.now() - 1 });
    expect((await execution.commit(classified)).ok).toBe(true);
    expect(broker.executing).toHaveBeenCalledOnce();
    expect(await execution.commit(classified)).toEqual({ ok: false });
    expect(broker.executing).toHaveBeenCalledOnce();
  });

  it("runs the text it received once, and sends no stop after the run settled", async () => {
    const { run, execution } = setup();
    execution.remember(delivered());
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    const rows = await execution.run({ attemptId: commit.attemptId, stoppable: true });
    expect(rows.rows).toEqual([{ one: 1 }]);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toMatch(
      /^\/\* gatekeeper req_0123456789ab [0-9a-f]{12} \*\/ SELECT 1$/,
    );
    await expect(execution.run({ attemptId: commit.attemptId, stoppable: true })).rejects.toThrow();
    expect(await execution.stop({ attemptId: commit.attemptId })).toEqual({ kind: "notFound" });
    expect(run).toHaveBeenCalledOnce();
    // The record went with the run: the request cannot be committed again.
    expect(await execution.commit(classified)).toEqual({ ok: false });
  });

  it("keeps a delivery that replaced the record while the run was reserved", async () => {
    const { execution } = setup();
    execution.remember(delivered());
    const first = await execution.commit(classified);
    execution.remember(delivered());
    if (!first.ok) throw new Error("commit refused");
    await execution.run({ attemptId: first.attemptId, stoppable: false });
    expect((await execution.commit(classified)).ok).toBe(true);
  });

  it("revokes a withdrawn attempt even when the broker refuses, and keeps the request", async () => {
    const { run, execution } = setup();
    execution.remember(delivered());
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    expect(await execution.withdraw({ attemptId: commit.attemptId })).toBe(false);
    await expect(
      execution.run({ attemptId: commit.attemptId, stoppable: false }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    // Withdrawn, the request waits for a later decision.
    expect((await execution.commit(classified)).ok).toBe(true);
  });
});

describe("the deadline of an attempt", () => {
  const classified = { requestId: "req_0123456789ab", leaseId: "l", sql: "SELECT 1" };
  const proposal = (expiresAt: number) => ({
    id: classified.requestId,
    sql: "SELECT 1",
    expiresAt,
  });

  function setup(leaseExpiresAt: number) {
    const reserved = vi.fn(async () => ({ attemptId: "attempt_000000000001", leaseExpiresAt }));
    const broker = { executing: reserved, withdrawExecution: vi.fn(async () => true) };
    const run = vi.fn(async (_sql: string) => ({ results: [{ rows: [] }] }));
    return { broker, run, execution: sqlExecution({ broker, run, engine: () => "postgresql" }) };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the deadline after building the statement, right before the hand-off", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    const reserved = vi.fn(async () => ({
      attemptId: "attempt_000000000001",
      leaseExpiresAt: 1_030_000,
    }));
    const run = vi.fn(async (_sql: string) => ({ results: [{ rows: [] }] }));
    const execution = sqlExecution({
      broker: { executing: reserved, withdrawExecution: vi.fn(async () => true) },
      run,
      // The page is suspended while the stoppable statement is built, past the deadline.
      engine: () => {
        vi.setSystemTime(1_030_000);
        return "postgresql";
      },
    });
    execution.remember(proposal(2_000_000));
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    await expect(execution.run({ attemptId: commit.attemptId, stoppable: true })).rejects.toThrow(
      "Unknown execution attempt",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("sends no SQL once the lease it was reserved under has ended", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    const { run, execution } = setup(1_030_000);
    execution.remember(proposal(2_000_000));
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    vi.setSystemTime(1_030_000);
    await expect(execution.run({ attemptId: commit.attemptId, stoppable: false })).rejects.toThrow(
      "Unknown execution attempt",
    );
    expect(run).not.toHaveBeenCalled();
    // Refused before it consumed anything: the attempt can still be withdrawn.
    expect(await execution.withdraw({ attemptId: commit.attemptId })).toBe(true);
  });

  it("follows a renewal acknowledged between the reservation and the run", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    const { run, execution } = setup(1_030_000);
    execution.remember(proposal(2_000_000));
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    execution.renewed({ id: classified.requestId, leaseId: "l", leaseExpiresAt: 1_045_000 });
    // An older answer that arrives late never moves the deadline back.
    execution.renewed({ id: classified.requestId, leaseId: "l", leaseExpiresAt: 1_031_000 });
    // Another lease of the same request moves nothing.
    execution.renewed({ id: classified.requestId, leaseId: "other", leaseExpiresAt: 1_090_000 });
    vi.setSystemTime(1_040_000);
    await execution.run({ attemptId: commit.attemptId, stoppable: false });
    expect(run).toHaveBeenCalledOnce();
  });

  it("keeps a renewal answered before the reservation, capped by the proposal's expiry", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    const early = setup(1_030_000);
    early.execution.remember(proposal(2_000_000));
    early.execution.renewed({ id: classified.requestId, leaseId: "l", leaseExpiresAt: 1_045_000 });
    const first = await early.execution.commit(classified);
    if (!first.ok) throw new Error("commit refused");
    vi.setSystemTime(1_040_000);
    await early.execution.run({ attemptId: first.attemptId, stoppable: false });
    expect(early.run).toHaveBeenCalledOnce();

    vi.setSystemTime(1_000_000);
    const capped = setup(1_030_000);
    capped.execution.remember(proposal(1_020_000));
    const second = await capped.execution.commit(classified);
    if (!second.ok) throw new Error("commit refused");
    capped.execution.renewed({ id: classified.requestId, leaseId: "l", leaseExpiresAt: 1_045_000 });
    vi.setSystemTime(1_020_000);
    await expect(
      capped.execution.run({ attemptId: second.attemptId, stoppable: false }),
    ).rejects.toThrow();
    expect(capped.run).not.toHaveBeenCalled();
  });

  it("names the attempt the broker issued on withdrawal", async () => {
    const { broker, execution } = setup(Date.now() + 30_000);
    execution.remember(proposal(Date.now() + 60_000));
    const commit = await execution.commit(classified);
    if (!commit.ok) throw new Error("commit refused");
    expect(commit.attemptId).toBe("attempt_000000000001");
    await execution.withdraw({ attemptId: commit.attemptId });
    expect(broker.withdrawExecution).toHaveBeenCalledWith(
      classified.requestId,
      "l",
      "attempt_000000000001",
    );
  });
});
