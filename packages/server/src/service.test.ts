import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTO_LIVE_MS, MAX_WAIT_MS, NOTIFY_COOLDOWN_MS } from "./config.js";
import { connectionScopeKey } from "./connection.js";
import {
  cancelQuery,
  getQueryResult,
  handOff,
  pollResults,
  ring,
  ringDue,
  submitQuery,
} from "./service.js";
import { RequestStore } from "./store.js";

afterEach(() => {
  vi.useRealTimers();
});

// Every submit path is gated on a session label, so seed one for s1; tests that
// need a label-less session make their own bare store.
function fresh() {
  const store = new RequestStore({ proposalTtlMs: 10_000 });
  store.upsertSession({ sessionId: "s1" });
  store.setSessionLabel("s1", "audit");
  return store;
}

describe("submitQuery", () => {
  it("enqueues a read-only query as pending", () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1", intent: "x" });
    expect(ticket.state).toBe("pending");
    expect(ticket.requestId).toMatch(/^req_/);
    expect(ticket.terminal).toBeUndefined();
  });

  it("now forwards a write/destructive query (advisory), stamping its class for the audit", () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "DELETE FROM t" });
    expect(ticket.state).toBe("pending");
    const stored = store.get(ticket.requestId);
    expect((stored?.policy as { class?: string })?.class).toBe("destructive");
  });

  it("still rejects an empty or multi-statement query before it is enqueued", () => {
    const store = fresh();
    expect(() => submitQuery(store, { sessionId: "s1", sql: "   " })).toThrowError(
      /INVALID_SQL_POLICY/,
    );
    expect(() =>
      submitQuery(store, { sessionId: "s1", sql: "SELECT 1; DROP TABLE t" }),
    ).toThrowError(/INVALID_SQL_POLICY/);
  });

  it("rejects a query when the session has no label, and succeeds once labeled", () => {
    const store = new RequestStore({ proposalTtlMs: 10_000 });
    expect(() => submitQuery(store, { sessionId: "s9", sql: "SELECT 1" })).toThrowError(
      /NO_SESSION_LABEL/,
    );
    store.upsertSession({ sessionId: "s9" });
    store.setSessionLabel("s9", "audit");
    expect(submitQuery(store, { sessionId: "s9", sql: "SELECT 1" }).state).toBe("pending");
  });
});

describe("getQueryResult", () => {
  it("returns pending immediately when waitMs is 0", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    const read = await getQueryResult(store, "s1", ticket.requestId, 0);
    expect(read.state).toBe("pending");
  });

  it("returns the approved terminal once the broker resolves it", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin", 1000)!;
    store.resolve(claimed.id, claimed.leaseId!, {
      status: "approved",
      rows: [{ ok: 1 }],
      fields: [{ name: "ok" }],
    });
    const read = await getQueryResult(store, "s1", ticket.requestId, 0);
    expect(read.state).toBe("approved");
    expect(read.terminal).toEqual({
      status: "approved",
      rows: [{ ok: 1 }],
      fields: [{ name: "ok" }],
      truncated: false,
      rowCount: 1,
    });
  });

  it("withholds overdue rows on reads and retries before the next purge", async () => {
    let now = 1000;
    const store = new RequestStore({ now: () => now, resultTtlMs: 100 });
    try {
      store.upsertSession({ sessionId: "s1" });
      store.setSessionLabel("s1", "audit");
      const input = { sessionId: "s1", sql: "SELECT 1", idempotencyKey: "retry" };
      const { requestId } = submitQuery(store, input);
      const claimed = store.claimNext("plugin", 1000)!;
      store.resolve(requestId, claimed.leaseId!, {
        status: "approved",
        rows: [{ a: 1 }],
        fields: [{ name: "a" }],
        truncated: true,
        rowCount: null,
        affectedRows: 0,
      });
      now += 100;
      expect(submitQuery(store, input).terminal?.rows).toEqual([{ a: 1 }]);
      now++;
      const read = await getQueryResult(store, "s1", requestId);
      expect(read.terminal).toEqual({
        status: "approved",
        purged: true,
        rows: [],
        fields: [],
        affectedRows: 0,
      });
      expect(submitQuery(store, input)).toEqual(read);
      expect(store.claimNext("plugin", 1000)).toBeNull();
      expect(store.get(requestId)?.result).toMatchObject({ rows: [{ a: 1 }] });
      store.sweep();
      expect(await getQueryResult(store, "s1", requestId)).toEqual(read);
    } finally {
      store.close();
    }
  });

  it("carries the changed-row count of an approved write", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "UPDATE t SET a = 1" });
    const claimed = store.claimNext("plugin", 1000)!;
    store.resolve(claimed.id, claimed.leaseId!, {
      status: "approved",
      rows: [],
      fields: [],
      affectedRows: 3,
    });
    const read = await getQueryResult(store, "s1", ticket.requestId, 0);
    expect(read.terminal).toEqual({
      status: "approved",
      rows: [],
      fields: [],
      truncated: false,
      rowCount: 0,
      affectedRows: 3,
    });
  });

  it.each([
    { sql: "SELECT a FROM t", rowCount: 25, affectedRows: undefined },
    { sql: "UPDATE t SET a = 1", rowCount: 0, affectedRows: 3 },
    { sql: "DELETE FROM t WHERE false", rowCount: 0, affectedRows: 0 },
    { sql: "UPDATE t SET a = 1 RETURNING a", rowCount: 3, affectedRows: 3 },
  ])(
    "keeps counts available after result purging for $sql",
    async ({ sql, rowCount, affectedRows }) => {
      let now = 1000;
      const store = new RequestStore({ now: () => now });
      try {
        const request = store.submit({ sessionId: "s1", sql });
        const claimed = store.claimNext("plugin", 1000)!;
        store.resolve(request.id, claimed.leaseId!, {
          status: "approved",
          rows: rowCount ? [{ a: "synthetic result value" }] : [],
          fields: [{ name: "a" }],
          rowCount,
          affectedRows,
          truncated: rowCount > 1,
        });
        now += 10 * 60_000 + 1;
        const beforePurge = await getQueryResult(store, "s1", request.id);
        store.sweep();
        const read = await getQueryResult(store, "s1", request.id, 0);
        expect(beforePurge).toEqual(read);
        expect(read.terminal).toEqual({
          status: "approved",
          purged: true,
          rows: [],
          fields: [],
          rowCount,
          ...(affectedRows !== undefined ? { affectedRows } : {}),
        });
        expect(store.get(request.id)?.result).toEqual({
          purged: true,
          rowCount,
          ...(affectedRows !== undefined ? { affectedRows } : {}),
        });
        expect(store.listActivity(null)[0]).toMatchObject({
          rowCount,
          affectedRows: affectedRows ?? null,
        });
        store.sweep();
        expect(
          store.readAudit(request.id).filter((entry) => entry.event === "result_purged"),
        ).toHaveLength(1);
      } finally {
        store.close();
      }
    },
  );

  it("wakes only after the holder commits, never on a rollback", async () => {
    vi.useFakeTimers();
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    store.takeLease("p", { connection: { databaseType: "postgresql" } }, 1000);
    const claimed = store.claimNext("p", 1000)!;
    const reads = vi.spyOn(store, "getForSession");
    const result = getQueryResult(store, "s1", ticket.requestId, 5000);
    const decide = () => {
      store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
      expect(vi.getTimerCount()).toBe(1);
    };
    expect(() =>
      store.asHolder("p", 1, () => {
        decide();
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    store.asHolder("p", 1, () => store.settleQueue());
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveBeenCalledOnce();
    store.asHolder("p", 1, decide);
    expect(vi.getTimerCount()).toBe(0);
    expect((await result).terminal).toEqual({ status: "rejected", reason: "no" });
  });

  it("wakes on expiry during submission and on a lost execution during a sweep", async () => {
    vi.useFakeTimers();
    const store = new RequestStore({ proposalTtlMs: 10 });
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const expired = getQueryResult(store, "s1", first.id, 5000);
    await vi.advanceTimersByTimeAsync(11);
    const next = store.submit({ sessionId: "s1", sql: "SELECT 2" });
    expect(vi.getTimerCount()).toBe(0);
    expect((await expired).state).toBe("expired");
    const lease = store.claimNext("p", 10)!;
    store.markExecuting(next.id, lease.leaseId!);
    const lost = getQueryResult(store, "s1", next.id, 5000);
    await vi.advanceTimersByTimeAsync(11);
    store.sweep();
    expect(vi.getTimerCount()).toBe(0);
    expect((await lost).terminal).toEqual({ status: "failed", error: "execution_unknown" });
  });

  // The contract every tool description and the skill promise: a wait that runs out is a
  // checkpoint, not an answer. If this ever became a throw or an error ticket, every one of
  // those surfaces would be lying.
  it("hands back the still-pending ticket when the wait runs out", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    vi.useFakeTimers();
    const result = getQueryResult(store, "s1", ticket.requestId, 5_000);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const read = await result;
    expect(read.state).toBe("pending");
    expect(read.terminal).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clamps a wait longer than the cap", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    vi.useFakeTimers();
    const result = getQueryResult(store, "s1", ticket.requestId, MAX_WAIT_MS * 4);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect((await result).state).toBe("pending");
  });

  it("enforces ownership", async () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    await expect(getQueryResult(store, "s2", ticket.requestId, 0)).rejects.toThrowError(
      /NOT_OWNER/,
    );
  });
});

describe("pollResults", () => {
  it("returns the states with a pending count when the wait runs out", async () => {
    const store = fresh();
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    submitQuery(store, { sessionId: "s1", sql: "SELECT 2" });
    vi.useFakeTimers();
    const controller = new AbortController();
    const result = pollResults(store, "s1", 501, controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    const snap = await result;
    expect(snap.pending).toBe(2);
    expect(snap.results.every((r) => r.state === "pending")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns on a decision in this session while another request keeps waiting", async () => {
    vi.useFakeTimers();
    const store = fresh();
    const a = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const b = store.submit({ sessionId: "s1", sql: "SELECT 2" });
    const other = store.submit({ sessionId: "s2", sql: "SELECT 3" });
    const controller = new AbortController();
    const waiting = getQueryResult(store, "s1", a.id, MAX_WAIT_MS, controller.signal);
    const poll = pollResults(store, "s1", MAX_WAIT_MS);
    store.cancel(other.id, "s2");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2);
    store.cancel(b.id, "s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    expect(await poll).toEqual({
      pending: 1,
      results: [
        { requestId: a.id, state: "pending", intent: null },
        { requestId: b.id, state: "cancelled", intent: null },
      ],
    });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("cancelQuery", () => {
  it("cancels a pending request", () => {
    const store = fresh();
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" });
    expect(cancelQuery(store, "s1", ticket.requestId).state).toBe("cancelled");
  });
});

describe("submitQuery desktop alert", () => {
  function fakeNotifier(active = true) {
    const labels: (string | null | undefined)[] = [];
    return {
      notifier: {
        active,
        sounds: active,
        probe: () => {},
        notify: (l: string | null | undefined) => labels.push(l),
        remind: () => {},
      },
      labels,
    };
  }

  it("alerts once for a fresh proposal, carrying the session label", () => {
    const store = fresh();
    const { notifier, labels } = fakeNotifier();
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    expect(labels).toEqual(["audit"]);
  });

  it("raises nothing when no notifier is passed, which is what keeps the suite silent", () => {
    const store = fresh();
    expect(() => submitQuery(store, { sessionId: "s1", sql: "SELECT 1" })).not.toThrow();
  });

  it("raises nothing on an idempotency replay", () => {
    const store = fresh();
    const { notifier, labels } = fakeNotifier();
    const input = { sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" };
    submitQuery(store, input, notifier);
    submitQuery(store, input, notifier);
    expect(labels).toHaveLength(1);
  });

  it("collapses a burst of fresh proposals into one alert", () => {
    const store = fresh();
    const { notifier, labels } = fakeNotifier();
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    submitQuery(store, { sessionId: "s1", sql: "SELECT 2" }, notifier);
    submitQuery(store, { sessionId: "s1", sql: "SELECT 3" }, notifier);
    expect(labels).toHaveLength(1);
  });

  // Off macOS the notifier reports itself inactive, and the cooldown row must not be
  // spent either, since the feature documents itself as absent there.
  it("does not even claim the cooldown when the notifier is inactive", () => {
    const store = fresh();
    const { notifier, labels } = fakeNotifier(false);
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    expect(labels).toEqual([]);
    expect(store.claimAlert(10_000)).toBe(true);
  });

  it("never lets a failing alert path break an accepted submit", () => {
    const store = fresh();
    const exploding = {
      active: true,
      probe: () => {},
      sounds: true,
      notify: () => {
        throw new Error("boom");
      },
      remind: () => {},
    };
    const ticket = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, exploding);
    expect(ticket.state).toBe("pending");
    expect(ticket.requestId).toMatch(/^req_/);
  });
});

describe("alerts while the plugin reports in", () => {
  function recorder(sounds = true, active = true) {
    const calls: string[] = [];
    return {
      notifier: {
        active,
        sounds,
        probe: () => {},
        notify: (l: string | null | undefined) => calls.push(`notify:${l}`),
        remind: () => calls.push("remind"),
      },
      calls,
    };
  }

  it("leaves every query to the plugin, and alerts at once when no plugin reports in", () => {
    const store = fresh();
    const { notifier, calls } = recorder();
    store.stampAuto("scope");
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    submitQuery(store, { sessionId: "s1", sql: "DELETE FROM t" }, notifier);
    submitQuery(store, { sessionId: "s1", sql: 'SELECT 1 AS "into"' }, notifier);
    expect(calls).toEqual([]);
    const other = fresh();
    submitQuery(other, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    expect(calls).toEqual(["notify:audit"]);
  });

  it("rings with the session label for a hand-off, and for what Auto mode stopped covering", () => {
    const store = fresh();
    const { notifier, calls } = recorder();
    store.stampAuto("scope");
    const held = submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, notifier);
    ring(store, notifier, handOff(store, notifier, [held.requestId]));
    expect(calls).toEqual(["notify:audit"]);
    const other = fresh();
    other.stampAuto("scope");
    submitQuery(other, { sessionId: "s1", sql: "SELECT 2" }, notifier);
    other.stampAuto(null);
    ringDue(other, notifier);
    expect(calls).toEqual(["notify:audit", "notify:audit"]);
  });

  it("reminds with the sound alone, and not at all when no sound is played", () => {
    let now = 0;
    const store = new RequestStore({ proposalTtlMs: 10_000, now: () => now });
    store.upsertSession({ sessionId: "s1" });
    store.setSessionLabel("s1", "audit");
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    now = 5_000;
    const banner = recorder(false);
    ringDue(store, banner.notifier);
    expect(banner.calls).toEqual([]);
    const both = recorder();
    ringDue(store, both.notifier);
    expect(both.calls).toEqual(["remind"]);
  });

  it("never throws out of the sweep, and leaves the window alone when switched off", () => {
    const store = fresh();
    const off = recorder(false, false);
    store.stampAuto("scope");
    submitQuery(store, { sessionId: "s1", sql: "SELECT 1" }, off.notifier);
    store.stampAuto(null);
    ringDue(store, off.notifier);
    expect(store.claimAlert(10_000)).toBe(true);
    store.close();
    expect(() => ringDue(store, recorder().notifier)).not.toThrow();
  });
});

// The whole life of one request, from submission to its decision, with the broker's alerts
// run at every step: only a request a human must decide ever rings.
describe("a request through the plugin", () => {
  const CONN = { connectionName: "app", databaseType: "postgresql", databaseName: "app" };
  const SCOPE = connectionScopeKey(CONN);
  const HALF_LIFE = 7.5 * 60_000;

  function setup() {
    const clock = { t: 1_000_000 };
    const store = new RequestStore({ proposalTtlMs: 2 * HALF_LIFE, now: () => clock.t });
    store.upsertSession({ sessionId: "s1" });
    store.setSessionLabel("s1", "audit");
    store.setConnection({ ...CONN, readOnly: false });
    const calls: string[] = [];
    const notifier = {
      active: true,
      sounds: true,
      probe: () => {},
      notify: () => calls.push("notify"),
      remind: () => calls.push("remind"),
    };
    const submit = (sql = "SELECT 1") =>
      submitQuery(store, { sessionId: "s1", sql }, notifier).requestId;
    // One /pending poll: the plugin reports in, names what it leaves to a human, claims.
    const poll = (attention: string[] = []) => {
      store.stampAuto(SCOPE);
      ring(store, notifier, handOff(store, notifier, attention));
      return store.claimNext("p", 30_000, SCOPE);
    };
    const sweep = () => ringDue(store, notifier);
    const approve = (lease: { id: string; leaseId: string | null }) => {
      store.markExecuting(lease.id, lease.leaseId!, { source: "automatic" });
      store.resolve(lease.id, lease.leaseId!, { status: "approved", rows: [], fields: [] });
    };
    return { clock, store, calls, submit, poll, sweep, approve };
  }

  it("never rings for a read Auto mode approves, then or later in its life", () => {
    const { clock, calls, submit, poll, sweep, approve } = setup();
    poll();
    submit();
    sweep();
    poll();
    clock.t += HALF_LIFE - 1;
    // Its first lease lapsed meanwhile: re-offered, and claimed again.
    const lease = poll()!;
    sweep();
    approve(lease);
    clock.t += HALF_LIFE;
    poll();
    sweep();
    expect(calls).toEqual([]);
  });

  it("rings once when the plugin leaves it to a human, then reminds once at half life", () => {
    const { clock, calls, submit, poll, sweep } = setup();
    poll();
    const id = submit("DELETE FROM t");
    poll();
    poll([id]);
    poll([id]);
    sweep();
    expect(calls).toEqual(["notify"]);
    clock.t += HALF_LIFE;
    poll();
    sweep();
    sweep();
    expect(calls).toEqual(["notify", "remind"]);
  });

  it("rings from the sweep once the plugin stops reporting, and at once with no plugin", () => {
    const { clock, calls, submit, poll, sweep } = setup();
    poll();
    submit();
    clock.t += AUTO_LIVE_MS - 1;
    sweep();
    expect(calls).toEqual([]);
    clock.t += 1;
    sweep();
    expect(calls).toEqual(["notify"]);
    clock.t += NOTIFY_COOLDOWN_MS;
    submit("SELECT 2");
    expect(calls).toEqual(["notify", "notify"]);
  });

  // A plugin older than the hand-off never sends `attention`, and the broker then records no
  // plugin to wait for (see broker.test.ts), so its submissions keep ringing at once.
  it("rings at once while the plugin's report is cleared", () => {
    const { store, calls, submit, poll } = setup();
    poll();
    store.stampAuto(null);
    submit();
    expect(calls).toEqual(["notify"]);
  });
});
