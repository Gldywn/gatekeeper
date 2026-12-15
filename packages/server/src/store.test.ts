import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AUTO_LIVE_MS } from "./config.js";
import { connectionScopeKey } from "./connection.js";
import { pollResults } from "./service.js";
import { releaseAlerts, remindAlerts } from "./store/alerts.js";
import { createContext, migrate } from "./store/db.js";
import { get, sweep } from "./store/requests.js";
import { heartbeatSession, upsertSession } from "./store/sessions.js";
import { RequestStore, StoreError } from "./store.js";

// The composite scope key the store now stamps for a connection, matching the
// { name, postgresql, name } shape every setConn helper below posts.
const scopeOf = (name: string) =>
  connectionScopeKey({ connectionName: name, databaseType: "postgresql", databaseName: name });

function makeStore(overrides: Record<string, unknown> = {}) {
  const clock = { t: 1000 };
  const store = new RequestStore({
    now: () => clock.t,
    proposalTtlMs: 10_000,
    maxPendingPerSession: 3,
    ...overrides,
  });
  return { store, clock };
}

const LEASE = 1_000;

it("retains approval attribution when result rows expire", () => {
  const { store, clock } = makeStore({ resultTtlMs: 100 });
  const request = store.submit({ sessionId: "s1", sql: "SELECT quantity FROM public.products" });
  const lease = store.claimNext("plugin", LEASE)!;
  const approval = {
    source: "automatic" as const,
    evaluation: {
      provider: "typesafe" as const,
      model: "jev-1.13.0" as const,
      policy: "auto-beta-1" as const,
      sqlDigest: "a".repeat(64),
      evaluatedAt: clock.t,
      eligible: true,
      reasons: [],
      probabilities: { read_only: 1 },
    },
  };
  store.markExecuting(request.id, lease.leaseId!, approval);
  store.resolve(request.id, lease.leaseId!, {
    status: "approved",
    rows: [{ quantity: 4 }],
    fields: [],
  });
  clock.t += 200;
  store.sweep();
  expect(store.get(request.id)?.result).toEqual({ purged: true, rowCount: 1 });
  expect(store.listActivity(null)[0].approval).toEqual(approval);
  store.close();
});

it("retains a local hold with human approval after result-row purging", () => {
  const { store, clock } = makeStore({ resultTtlMs: 100 });
  const request = store.submit({ sessionId: "s1", sql: "SELECT 1", policy: { class: "read" } });
  const lease = store.claimNext("plugin", LEASE)!;
  const autoHold = { sent: false, reason: "Metadata unavailable" };
  store.markExecuting(request.id, lease.leaseId!);
  const resolved = store.resolve(
    request.id,
    lease.leaseId!,
    {
      status: "approved",
      rows: [{ value: 1 }],
      fields: [],
    },
    autoHold,
  );
  expect(resolved.policy).toEqual({ class: "read", approval: { source: "human" }, autoHold });
  clock.t += 200;
  store.sweep();
  expect(store.get(request.id)?.result).toEqual({ purged: true, rowCount: 1 });
  expect(store.listActivity(null)[0]).toMatchObject({ approval: { source: "human" }, autoHold });
  store.close();
});

describe("submit", () => {
  it("enqueues a pending request", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1", intent: "check" });
    expect(req.state).toBe("pending");
    expect(req.sql).toBe("SELECT 1");
    expect(req.intent).toBe("check");
    expect(store.get(req.id)?.state).toBe("pending");
  });

  it("returns the same request for a repeated idempotency key with the same SQL", () => {
    const { store } = makeStore();
    const a = store.submit({ sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" });
    const b = store.submit({ sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" });
    expect(b.id).toBe(a.id);
    expect(b.sql).toBe("SELECT 1");
  });

  it("rejects a repeated idempotency key carrying different SQL", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" });
    expect(() =>
      store.submit({ sessionId: "s1", sql: "SELECT 2", idempotencyKey: "k1" }),
    ).toThrowError(StoreError);
  });

  it("enforces per-session backpressure", () => {
    const { store } = makeStore({ maxPendingPerSession: 2 });
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    expect(() => store.submit({ sessionId: "s1", sql: "SELECT 3" })).toThrowError(StoreError);
    // a different session is unaffected
    expect(store.submit({ sessionId: "s2", sql: "SELECT 9" }).state).toBe("pending");
  });

  it("frees a place when both the lease and the proposal have lapsed", () => {
    const { store, clock } = makeStore({ maxPendingPerSession: 1 });
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("plugin", LEASE);
    clock.t = first.expiresAt + 1;
    expect(store.submit({ sessionId: "s1", sql: "SELECT 2" }).state).toBe("pending");
    expect(store.get(first.id)?.state).toBe("expired");
  });
});

describe("claim + resolve", () => {
  it("claims the oldest pending under a lease without removing it", () => {
    const { store, clock } = makeStore();
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    clock.t += 5;
    store.submit({ sessionId: "s1", sql: "SELECT 2" });

    const claimed = store.claimNext("plugin-a", LEASE);
    expect(claimed?.id).toBe(first.id);
    expect(claimed?.state).toBe("leased");
    expect(claimed?.leaseId).toBeTruthy();
    // non-destructive: still present, now leased
    expect(store.get(first.id)?.state).toBe("leased");
  });

  it("returns null when nothing is pending", () => {
    const { store } = makeStore();
    expect(store.claimNext("plugin-a", LEASE)).toBeNull();
  });

  it("resolves approved with the held lease", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    const done = store.resolve(claimed.id, claimed.leaseId!, {
      status: "approved",
      rows: [{ ok: 1 }],
      fields: [{ name: "ok" }],
    });
    expect(done.state).toBe("approved");
    expect(done.result).toEqual({
      rows: [{ ok: 1 }],
      fields: [{ name: "ok" }],
      truncated: false,
      rowCount: 1,
    });
  });

  it("rejects a stale lease and cannot double-resolve", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    expect(() =>
      store.resolve(claimed.id, claimed.leaseId!, {
        status: "approved",
        rows: [],
        fields: [],
      }),
    ).toThrowError(/LEASE_CONFLICT|does not hold/);
  });
});

describe("lease recovery", () => {
  it("re-offers a proposal whose lease expired before a decision", () => {
    const { store, clock } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("plugin-a", LEASE);
    clock.t += LEASE + 1;
    const reclaimed = store.claimNext("plugin-b", LEASE);
    expect(reclaimed?.id).toBe(req.id);
    expect(reclaimed?.pluginId).toBe("plugin-b");
  });

  it("never offers a stale card, even when the claim itself releases its lease", () => {
    const { store, clock } = makeStore();
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("plugin-a", LEASE);
    const second = store.submit({ sessionId: "s1", sql: "SELECT 2" });
    clock.t = second.expiresAt + 1;
    expect(store.claimNext("plugin-b", LEASE)).toBeNull();
    expect(store.get(first.id)?.state).toBe("expired");
    expect(store.get(second.id)?.state).toBe("expired");
  });

  it("fails an execution whose lease expired as execution_unknown", () => {
    const { store, clock } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!);
    clock.t += LEASE + 1;
    store.sweep();
    const after = store.get(req.id);
    expect(after?.state).toBe("failed");
    expect(after?.result).toEqual({ error: "execution_unknown" });
    // it must NOT be re-offered
    expect(store.claimNext("plugin-b", LEASE)).toBeNull();
  });

  it("rejects lease operations once the lease has expired, before any sweep", () => {
    const { store, clock } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    clock.t += LEASE + 1;
    // no sweep has run yet; the expired lease must still be refused
    expect(() => store.markExecuting(claimed.id, claimed.leaseId!)).toThrowError(/expired/);
  });
});

describe("inflight re-hydration", () => {
  it("returns the leased proposals held by a plugin, scoped to it", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    // only the leased one (not the still-pending sibling), and only for its holder
    expect(store.listInflight("plugin-a", null).map((p) => p.id)).toEqual([claimed.id]);
    expect(store.listInflight("plugin-b", null)).toEqual([]);
  });

  it("omits a proposal whose lease has expired", () => {
    const { store, clock } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("plugin-a", LEASE);
    clock.t += LEASE + 1;
    expect(store.listInflight("plugin-a", null)).toEqual([]);
  });

  it("scopes to the queried connection", () => {
    const { store } = makeStore();
    store.setConnection({
      connectionName: "A",
      databaseType: "postgresql",
      databaseName: "A",
      readOnly: false,
    });
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("plugin-a", LEASE, scopeOf("A"));
    expect(store.listInflight("plugin-a", scopeOf("A"))).toHaveLength(1);
    expect(store.listInflight("plugin-a", scopeOf("B"))).toEqual([]);
  });

  it("omits an executing proposal (it is not re-adopted)", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!);
    expect(store.listInflight("plugin-a", null)).toEqual([]);
  });
});

describe("session-wide result polling", () => {
  it("lists open and recently-decided requests as states, dropping stale ones", () => {
    const { store, clock } = makeStore({ resultTtlMs: 1_000 });
    store.submit({ sessionId: "s1", sql: "SELECT 1", intent: "one" });
    store.submit({ sessionId: "s1", sql: "SELECT 2", intent: "two" });
    const claimed = store.claimNext("p", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    // the decided one (rejected) plus the still-pending one, states only, never rows
    const list = store.listSessionRequests("s1");
    expect(list.map((r) => r.state).sort()).toEqual(["pending", "rejected"]);
    expect(JSON.stringify(list)).not.toContain("rows");
    expect(store.listSessionRequests("other")).toEqual([]);
    // once the decided one ages past resultTtl, it drops off; the pending stays
    clock.t += 1_001;
    expect(store.listSessionRequests("s1").map((r) => r.state)).toEqual(["pending"]);
  });

  it("poll_results returns a snapshot with the pending count", async () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    const snap = await pollResults(store, "s1", 0);
    expect(snap.pending).toBe(2);
    expect(snap.results.every((r) => r.state === "pending")).toBe(true);
  });
});

describe("cancel + expiry + ownership", () => {
  it("cancels a pending request but not a terminal one", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    expect(store.cancel(req.id, "s1").state).toBe("cancelled");
    expect(() => store.cancel(req.id, "s1")).toThrowError(/INVALID_STATE/);
  });

  it("expires a pending proposal past its TTL", () => {
    const { store, clock } = makeStore({ proposalTtlMs: 500 });
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    clock.t += 501;
    store.sweep();
    expect(store.get(req.id)?.state).toBe("expired");
  });

  it("guards ownership on lookup", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    expect(() => store.getForSession(req.id, "s2")).toThrowError(/NOT_OWNER/);
    expect(() => store.getForSession("req_missing", "s1")).toThrowError(/NOT_FOUND/);
  });
});

describe("audit trail", () => {
  it("records the full lifecycle of an approved request", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("plugin-a", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!);
    store.resolve(claimed.id, claimed.leaseId!, {
      status: "approved",
      rows: [{}, {}],
      fields: [],
    });
    const trail = store.readAudit(req.id);
    expect(trail.map((e) => e.event)).toEqual(["submitted", "claimed", "executing", "approved"]);
    expect(trail.find((e) => e.event === "approved")?.detail).toBe("2 rows");
    expect(trail.find((e) => e.event === "submitted")?.sqlDigest).toMatch(/^[0-9a-f]{16}$/);
  });

  it("records execution_unknown when an executing lease is swept", () => {
    const { store, clock } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!);
    clock.t += LEASE + 1;
    store.sweep();
    expect(store.readAudit(req.id).map((e) => e.event)).toContain("execution_unknown");
  });

  it("keeps the load check's flag of an execution whose outcome was never recorded", () => {
    const { store, clock } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!, undefined, undefined, true);
    clock.t += LEASE + 1;
    store.sweep();
    const entry = store.listActivity(null).find((e) => e.id === req.id);
    expect(entry).toMatchObject({ state: "failed", heavy: true });
  });

  it("never stores the raw SQL", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT secret FROM users" });
    for (const entry of store.readAudit(req.id)) {
      expect(JSON.stringify(entry)).not.toContain("secret");
    }
  });
});

describe("result retention", () => {
  it("strips approved result rows after the retention window", () => {
    const { store, clock } = makeStore({ resultTtlMs: 1_000 });
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, {
      status: "approved",
      rows: [{ ok: 1 }],
      fields: [{ name: "ok" }],
    });
    // within the window the rows are intact
    store.sweep();
    const before = store.get(claimed.id)!;
    expect((before.result as { rows?: unknown[] }).rows).toEqual([{ ok: 1 }]);

    clock.t += 1_001;
    store.sweep();
    const after = store.get(claimed.id)!;
    expect(after.state).toBe("approved");
    expect((after.result as { purged?: boolean; rows?: unknown[] }).purged).toBe(true);
    expect((after.result as { rows?: unknown[] }).rows).toBeUndefined();
    expect(store.readAudit(claimed.id).map((e) => e.event)).toContain("result_purged");
  });

  it("does not re-purge or touch rejected results", () => {
    const { store, clock } = makeStore({ resultTtlMs: 1_000 });
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    clock.t += 5_000;
    store.sweep();
    store.sweep();
    // a rejected outcome carries no rows to strip and logs no purge
    expect(store.readAudit(claimed.id).filter((e) => e.event === "result_purged")).toHaveLength(0);
  });

  it("purges a result SQLite cannot parse without failing the sweep or the queue", () => {
    const { store, clock } = makeStore({ resultTtlMs: 1_000 });
    let deep: unknown = 0;
    for (let i = 0; i < 1_001; i++) deep = [deep];
    store.submit({ sessionId: "s1", sql: "SELECT deep" });
    const bad = store.claimNext("p", LEASE)!;
    store.resolve(bad.id, bad.leaseId!, { status: "approved", rows: [{ v: deep }], fields: [] });
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const good = store.claimNext("p", LEASE)!;
    store.resolve(good.id, good.leaseId!, {
      status: "approved",
      rows: [{ ok: 1 }],
      fields: [],
      rowCount: 50,
      affectedRows: 0,
    });

    clock.t += 1_001;
    store.sweep();
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    expect(store.claimNext("p", LEASE)).not.toBeNull();

    expect(store.get(bad.id)?.result).toEqual({ purged: true });
    expect(store.get(good.id)?.result).toEqual({ purged: true, rowCount: 50, affectedRows: 0 });
    for (const id of [bad.id, good.id]) {
      expect(store.readAudit(id).filter((e) => e.event === "result_purged")).toHaveLength(1);
    }
  });
});

describe("multi-process (two connections, one file)", () => {
  function tmpDbPath(): string {
    return join(tmpdir(), `gk-mp-${Math.random().toString(36).slice(2)}.db`);
  }
  function cleanup(path: string): void {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${path}${suffix}`, { force: true });
    }
  }

  it("picks up a decision from another connection at the 250 ms fallback", async () => {
    vi.useFakeTimers();
    const path = tmpDbPath();
    const now = () => 1000;
    const a = new RequestStore({ path, now });
    const b = new RequestStore({ path, now });
    try {
      const req = a.submit({ sessionId: "s1", sql: "SELECT 1" });
      expect(b.get(req.id)?.state).toBe("pending");
      const result = pollResults(a, "s1", 5000);
      b.cancel(req.id, "s1");
      await vi.advanceTimersByTimeAsync(249);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      expect((await result).results[0].state).toBe("cancelled");
    } finally {
      vi.useRealTimers();
      a.close();
      b.close();
      cleanup(path);
    }
  });

  it("holds the write lock while reading counts for the periodic purge", () => {
    const path = tmpDbPath();
    const owner = createContext({ path, now: () => 2000, resultTtlMs: 100 });
    const other = createContext({ path });
    try {
      migrate(owner.db);
      upsertSession(owner, { sessionId: "s1" });
      owner.db.exec(`INSERT INTO requests
        (id, created_at, session_id, sql, state, decided_at, result_json, expires_at)
        VALUES ('r', 1, 's1', 'SELECT 1', 'approved', 2, '{"rows":[{}]}', 3)`);
      other.db.pragma("busy_timeout = 0");
      let blocked = false;
      owner.db.function("json_valid", (_text: unknown) => {
        try {
          heartbeatSession(other, "s1");
        } catch (err) {
          if ((err as { code: string }).code !== "SQLITE_BUSY") throw err;
          blocked = true;
        }
        return 1;
      });
      sweep(owner);
      expect(blocked).toBe(true);
      expect(get(other, "r")?.result).toEqual({ purged: true, rowCount: 1 });
    } finally {
      other.db.close();
      owner.db.close();
      cleanup(path);
    }
  });

  it("never lets two connections claim the same proposal", () => {
    const path = tmpDbPath();
    const now = () => 1000;
    const a = new RequestStore({ path, now });
    const b = new RequestStore({ path, now });
    try {
      a.submit({ sessionId: "s1", sql: "SELECT 1" });
      const first = a.claimNext("plugin-a", 1000);
      const second = b.claimNext("plugin-b", 1000);
      expect(first).not.toBeNull();
      expect(second).toBeNull();
    } finally {
      a.close();
      b.close();
      cleanup(path);
    }
  });

  it("refuses a stale lease holder after the proposal is re-offered to another connection", () => {
    const path = tmpDbPath();
    const clock = { t: 1000 };
    const now = () => clock.t;
    const a = new RequestStore({ path, now });
    const b = new RequestStore({ path, now });
    try {
      const req = a.submit({ sessionId: "s1", sql: "SELECT 1" });
      const held = a.claimNext("plugin-a", 1000)!;
      clock.t += 1001; // a's lease expires
      b.sweep(); // b re-offers it
      const reclaimed = b.claimNext("plugin-b", 1000)!;
      expect(reclaimed.id).toBe(req.id);
      // a is now a stale writer; its lease must be refused
      expect(() =>
        a.resolve(held.id, held.leaseId!, { status: "approved", rows: [], fields: [] }),
      ).toThrowError(/LEASE_CONFLICT|does not hold/);
      // b, the current owner, resolves fine
      expect(
        b.resolve(reclaimed.id, reclaimed.leaseId!, {
          status: "approved",
          rows: [],
          fields: [],
        }).state,
      ).toBe("approved");
    } finally {
      a.close();
      b.close();
      cleanup(path);
    }
  });
});

describe("session identity", () => {
  it("records and refreshes a session's harness and project", () => {
    const { store, clock } = makeStore();
    store.upsertSession({
      sessionId: "s1",
      harness: "claude-code",
      harnessVersion: "1.2.3",
      project: "gatekeeper",
    });
    expect(store.getSession("s1")).toMatchObject({
      sessionId: "s1",
      harness: "claude-code",
      harnessVersion: "1.2.3",
      project: "gatekeeper",
    });
    // a later partial upsert keeps prior non-null values and bumps last_seen
    clock.t += 100;
    store.upsertSession({ sessionId: "s1", project: "gatekeeper" });
    const s = store.getSession("s1")!;
    expect(s.harness).toBe("claude-code");
    expect(s.lastSeen).toBe(clock.t);
  });

  it("returns null for an unknown session", () => {
    expect(makeStore().store.getSession("nope")).toBeNull();
  });
});

describe("retention", () => {
  it("retains decisions and their sessions, pruning only technical events and orphan sessions", () => {
    const { store, clock } = makeStore({ retentionMs: 1_000 });
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    store.upsertSession({ sessionId: "s1", harness: "codex" });
    store.setSessionLabel("s1", "Historical review");
    store.upsertSession({ sessionId: "orphan", harness: "codex" });
    clock.t += 1_001;
    store.sweep();
    expect(store.get(req.id)?.state).toBe("rejected");
    expect(store.readAudit(req.id)).toHaveLength(0);
    expect(store.getSession("s1")?.sessionLabel).toBe("Historical review");
    expect(store.getSession("orphan")).toBeNull();
    clock.t += 365 * 24 * 60 * 60_000;
    store.sweep();
    expect(store.listActivity(null)[0]).toMatchObject({
      id: req.id,
      state: "rejected",
      reason: "no",
      sql: "SELECT 1",
      harness: "codex",
      sessionLabel: "Historical review",
    });
  });

  it("keeps terminal rows within the window", () => {
    const { store } = makeStore({ retentionMs: 60_000 });
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("p", LEASE)!;
    store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    store.sweep();
    expect(store.get(req.id)?.state).toBe("rejected");
  });
});

describe("connection binding", () => {
  function setConn(store: RequestStore, name: string): void {
    store.setConnection({
      connectionName: name,
      databaseType: "postgresql",
      databaseName: name,
      readOnly: false,
    });
  }

  it("offers a proposal only on the connection it was submitted under", () => {
    const { store } = makeStore();
    setConn(store, "prod");
    const a = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    setConn(store, "local");
    const b = store.submit({ sessionId: "s1", sql: "SELECT 2" });
    // a plugin on "local" gets only the local-stamped proposal
    expect(store.claimNext("p", LEASE, scopeOf("local"))?.id).toBe(b.id);
    expect(store.claimNext("p", LEASE, scopeOf("local"))).toBeNull();
    // the prod-stamped one waits for a prod plugin
    expect(store.claimNext("p", LEASE, scopeOf("prod"))?.id).toBe(a.id);
  });

  it("still offers unstamped proposals to any connection", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    expect(store.claimNext("p", LEASE, "whatever")?.id).toBe(req.id);
  });
});

describe("presence", () => {
  function setConn(store: RequestStore, name: string): void {
    store.setConnection({
      connectionName: name,
      databaseType: "postgresql",
      databaseName: name,
      readOnly: false,
    });
  }

  it("records identity and activity on upsert; heartbeat refreshes presence only", () => {
    const { store, clock } = makeStore();
    store.upsertSession({ sessionId: "s1", harness: "claude-code", project: "gatekeeper" });
    const created = store.getSession("s1");
    expect(created?.harness).toBe("claude-code");
    expect(created?.lastActive).toBe(clock.t);
    expect(created?.leftAt).toBeNull();

    clock.t += 5_000;
    store.heartbeatSession("s1");
    const beat = store.getSession("s1");
    expect(beat?.lastSeen).toBe(clock.t);
    // A heartbeat is presence, not activity: last_active must not move.
    expect(beat?.lastActive).toBe(created?.lastActive);
  });

  it("marks a session as left, and a later upsert revives it", () => {
    const { store, clock } = makeStore();
    store.upsertSession({ sessionId: "s1" });
    clock.t += 1_000;
    store.markSessionLeft("s1");
    expect(store.getSession("s1")?.leftAt).toBe(clock.t);
    store.upsertSession({ sessionId: "s1" });
    expect(store.getSession("s1")?.leftAt).toBeNull();
  });

  it("lists sessions for a connection with their open request counts", () => {
    const { store } = makeStore();
    setConn(store, "staging");
    store.upsertSession({ sessionId: "s1", harness: "claude-code" });
    store.setSessionLabel("s1", "audit");
    store.submit({ sessionId: "s1", sql: "SELECT 1", intent: "check tables" });
    setConn(store, "other");
    store.upsertSession({ sessionId: "s2", harness: "codex" });
    store.setSessionLabel("s2", "audit");

    const staging = store.listSessions(scopeOf("staging"));
    expect(staging.map((s) => s.sessionId)).toEqual(["s1"]);
    expect(staging[0].pendingCount).toBe(1);
    expect(staging[0].connection).toBe(scopeOf("staging"));
    expect(staging[0].lastIntent).toBe("check tables");

    const other = store.listSessions(scopeOf("other"));
    expect(other.map((s) => s.sessionId)).toEqual(["s2"]);
    expect(other[0].pendingCount).toBe(0);
  });

  it("scopes each session's pending count to the queried connection", () => {
    const { store } = makeStore();
    store.upsertSession({ sessionId: "s1" }); // unstamped: visible on every connection
    store.setSessionLabel("s1", "audit");
    setConn(store, "A");
    store.submit({ sessionId: "s1", sql: "SELECT 1" }); // request stamped A
    expect(store.listSessions(scopeOf("A"))[0].pendingCount).toBe(1);
    expect(store.listSessions(scopeOf("B"))[0].pendingCount).toBe(0);
  });

  it("heartbeat does not re-tag the session's connection", () => {
    const { store } = makeStore();
    setConn(store, "A");
    store.upsertSession({ sessionId: "s1" });
    setConn(store, "B");
    store.heartbeatSession("s1");
    expect(store.getSession("s1")?.connection).toBe(scopeOf("A"));
  });

  it("stores an agent-set session label surfaced in the roster", () => {
    const { store } = makeStore();
    setConn(store, "staging");
    store.upsertSession({ sessionId: "s1", harness: "claude-code" });
    // No label yet: getSession has none and the roster hides the agent.
    expect(store.getSession("s1")?.sessionLabel).toBeNull();
    expect(store.listSessions(scopeOf("staging"))).toHaveLength(0);
    store.setSessionLabel("s1", "Support SUP-1042");
    expect(store.listSessions(scopeOf("staging"))[0].sessionLabel).toBe("Support SUP-1042");
    // getSession carries the label too, so /pending can surface it in detail.
    expect(store.getSession("s1")?.sessionLabel).toBe("Support SUP-1042");
  });

  it("hides a label-less session from the roster until it is labeled", () => {
    const { store } = makeStore();
    setConn(store, "staging");
    store.upsertSession({ sessionId: "s1", harness: "claude-code" });
    expect(store.listSessions(scopeOf("staging"))).toHaveLength(0);
    // A whitespace-only label does not count as a label.
    store.setSessionLabel("s1", "   ");
    expect(store.listSessions(scopeOf("staging"))).toHaveLength(0);
    store.setSessionLabel("s1", "audit");
    expect(store.listSessions(scopeOf("staging")).map((s) => s.sessionId)).toEqual(["s1"]);
  });

  it("drops a session idle past the roster TTL even while it heartbeats", () => {
    const { store, clock } = makeStore({ rosterIdleTtlMs: 1_000 });
    setConn(store, "staging");
    store.upsertSession({ sessionId: "s1", harness: "claude-code" });
    store.setSessionLabel("s1", "audit");
    clock.t += 2_000;
    store.heartbeatSession("s1");
    expect(store.listSessions(scopeOf("staging"))).toHaveLength(0);
    // It returns on its next real action.
    store.upsertSession({ sessionId: "s1", harness: "claude-code" });
    expect(store.listSessions(scopeOf("staging"))).toHaveLength(1);
  });
});

describe("listActivity", () => {
  function setConn(store: RequestStore, name: string): void {
    store.setConnection({
      connectionName: name,
      databaseType: "postgresql",
      databaseName: name,
      readOnly: false,
    });
  }

  it("returns terminal requests newest-first, connection-scoped, with no row data", () => {
    const { store, clock } = makeStore();
    setConn(store, "prod");
    store.upsertSession({ sessionId: "s1", harness: "claude-code", project: "gatekeeper" });

    // Approved: rows carry secrets that must never reach the activity feed.
    const approved = store.submit({
      sessionId: "s1",
      sql: "SELECT email FROM users",
      intent: "peek",
    });
    const ca = store.claimNext("p", LEASE, scopeOf("prod"))!;
    store.resolve(ca.id, ca.leaseId!, {
      status: "approved",
      rows: [{ email: "alice@example.com" }, { email: "bob@example.com" }],
      fields: [{ name: "email" }],
    });

    // Rejected with a human reason.
    clock.t += 10;
    const rejected = store.submit({ sessionId: "s1", sql: "DELETE FROM users", intent: "cleanup" });
    const cr = store.claimNext("p", LEASE, scopeOf("prod"))!;
    store.resolve(cr.id, cr.leaseId!, { status: "rejected", reason: "not read-only" });

    // Failed with an engine error.
    clock.t += 10;
    const failed = store.submit({ sessionId: "s1", sql: "SELECT * FROM missing" });
    const cf = store.claimNext("p", LEASE, scopeOf("prod"))!;
    store.resolve(cf.id, cf.leaseId!, { status: "failed", error: "relation does not exist" });

    // A still-pending request is not terminal and must not appear.
    store.submit({ sessionId: "s1", sql: "SELECT 1" });

    // A terminal request on another connection must not appear.
    setConn(store, "other");
    const elsewhere = store.submit({ sessionId: "s1", sql: "SELECT 9" });
    const ce = store.claimNext("p", LEASE, scopeOf("other"))!;
    store.resolve(ce.id, ce.leaseId!, { status: "rejected", reason: "no" });

    const activity = store.listActivity(scopeOf("prod"));
    // Newest-first; the pending and the other-connection entries are excluded.
    expect(activity.map((e) => e.id)).toEqual([failed.id, rejected.id, approved.id]);
    expect(activity.map((e) => e.id)).not.toContain(elsewhere.id);

    // No result-row content anywhere in the payload.
    const serialized = JSON.stringify(activity);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("bob@example.com");

    const a = activity.find((e) => e.id === approved.id)!;
    // The approved entry contributes only a scalar count and its metadata.
    expect(a.state).toBe("approved");
    expect(a.rowCount).toBe(2);
    expect(a.reason).toBeNull();
    expect(a).not.toHaveProperty("rows");
    expect(a).not.toHaveProperty("result");
    expect(a.sql).toBe("SELECT email FROM users");
    expect(a.intent).toBe("peek");
    // Session identity is joined from the sessions table.
    expect(a.harness).toBe("claude-code");
    expect(a.project).toBe("gatekeeper");

    const r = activity.find((e) => e.id === rejected.id)!;
    expect(r.reason).toBe("not read-only");
    expect(r.rowCount).toBeNull();

    const f = activity.find((e) => e.id === failed.id)!;
    expect(f.error).toBe("relation does not exist");
  });

  it("carries no row content once an approved result is purged", () => {
    const { store, clock } = makeStore({ resultTtlMs: 1_000 });
    setConn(store, "prod");
    store.submit({ sessionId: "s1", sql: "SELECT ssn FROM people" });
    const c = store.claimNext("p", LEASE, scopeOf("prod"))!;
    store.resolve(c.id, c.leaseId!, {
      status: "approved",
      rows: [{ ssn: "123-45-6789" }],
      fields: [{ name: "ssn" }],
    });
    clock.t += 1_001;
    store.sweep(); // strips the rows, leaving an approved-but-purged terminal
    const entry = store.listActivity(scopeOf("prod"))[0];
    expect(entry.state).toBe("approved");
    expect(entry.rowCount).toBe(1);
    expect(JSON.stringify(entry)).not.toContain("123-45-6789");
  });

  it("honours the row limit", () => {
    const { store, clock } = makeStore();
    setConn(store, "prod");
    for (let i = 0; i < 5; i++) {
      clock.t += 1;
      store.submit({ sessionId: "s1", sql: `SELECT ${i}` });
      const c = store.claimNext("p", LEASE, scopeOf("prod"))!;
      store.resolve(c.id, c.leaseId!, { status: "rejected", reason: "no" });
    }
    expect(store.listActivity(scopeOf("prod"), 2)).toHaveLength(2);
  });

  it("still lists an unstamped terminal request on any connection", () => {
    const { store } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const c = store.claimNext("p", LEASE)!;
    store.resolve(c.id, c.leaseId!, { status: "rejected", reason: "no" });
    expect(store.listActivity("whatever").map((e) => e.id)).toEqual([req.id]);
  });
});

describe("composite connection scope", () => {
  function setConn(store: RequestStore, name: string, type: string, db: string): void {
    store.setConnection({
      connectionName: name,
      databaseType: type,
      databaseName: db,
      readOnly: false,
    });
  }
  const key = (name: string, type: string, db: string) =>
    connectionScopeKey({ connectionName: name, databaseType: type, databaseName: db });

  it("never claims another connection's queries when the display name collides", () => {
    const { store } = makeStore();
    // Same display name, different engine: a Postgres and a MySQL "gatekeeper_test".
    setConn(store, "gatekeeper_test", "postgresql", "gatekeeper_test");
    const pg = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    setConn(store, "gatekeeper_test", "mysql", "gatekeeper_test");
    const my = store.submit({ sessionId: "s1", sql: "SELECT 2" });

    const pgKey = key("gatekeeper_test", "postgresql", "gatekeeper_test");
    const myKey = key("gatekeeper_test", "mysql", "gatekeeper_test");
    expect(pgKey).not.toBe(myKey);

    // The MySQL plugin claims only the MySQL-stamped proposal, never the Postgres one.
    expect(store.claimNext("p", LEASE, myKey)?.id).toBe(my.id);
    expect(store.claimNext("p", LEASE, myKey)).toBeNull();
    // The Postgres-stamped one still waits for its own plugin.
    expect(store.claimNext("p", LEASE, pgKey)?.id).toBe(pg.id);
  });

  it("separates the roster and activity for same-named different-engine connections", () => {
    const { store } = makeStore();
    const pgKey = key("gk", "postgresql", "gk");
    const myKey = key("gk", "mysql", "gk");

    setConn(store, "gk", "postgresql", "gk");
    store.upsertSession({ sessionId: "s-pg", harness: "claude-code" });
    store.setSessionLabel("s-pg", "pg audit");
    const pgReq = store.submit({ sessionId: "s-pg", sql: "SELECT 1" });
    const cp = store.claimNext("p", LEASE, pgKey)!;
    store.resolve(cp.id, cp.leaseId!, { status: "rejected", reason: "no" });

    setConn(store, "gk", "mysql", "gk");
    store.upsertSession({ sessionId: "s-my", harness: "codex" });
    store.setSessionLabel("s-my", "my audit");
    const myReq = store.submit({ sessionId: "s-my", sql: "SELECT 2" });
    const cm = store.claimNext("p", LEASE, myKey)!;
    store.resolve(cm.id, cm.leaseId!, { status: "rejected", reason: "no" });

    expect(store.listSessions(pgKey).map((s) => s.sessionId)).toEqual(["s-pg"]);
    expect(store.listSessions(myKey).map((s) => s.sessionId)).toEqual(["s-my"]);
    expect(store.listActivity(pgKey).map((e) => e.id)).toEqual([pgReq.id]);
    expect(store.listActivity(myKey).map((e) => e.id)).toEqual([myReq.id]);
  });

  it("still shares state across the identical connection (same name, engine, database)", () => {
    const { store } = makeStore();
    const k = key("gk", "postgresql", "app");
    setConn(store, "gk", "postgresql", "app");
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    // A second plugin instance on the exact same connection claims and re-adopts it.
    const claimed = store.claimNext("plugin-x", LEASE, k)!;
    expect(claimed.id).toBe(req.id);
    expect(store.listInflight("plugin-x", k).map((p) => p.id)).toEqual([req.id]);
  });

  it("separates two connections that differ only by database name", () => {
    const { store } = makeStore();
    const appKey = key("gk", "postgresql", "app");
    const analyticsKey = key("gk", "postgresql", "analytics");
    expect(appKey).not.toBe(analyticsKey);

    setConn(store, "gk", "postgresql", "app");
    const appReq = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    expect(store.claimNext("p", LEASE, analyticsKey)).toBeNull();
    expect(store.claimNext("p", LEASE, appKey)?.id).toBe(appReq.id);
  });
});

describe("alert cooldown", () => {
  it("grants the first claim", () => {
    const { store } = makeStore();
    expect(store.claimAlert(10_000)).toBe(true);
  });

  it("refuses a second claim inside the window, so a burst is one banner", () => {
    const { store } = makeStore();
    expect(store.claimAlert(10_000)).toBe(true);
    expect(store.claimAlert(10_000)).toBe(false);
    expect(store.claimAlert(10_000)).toBe(false);
  });

  it("grants again once the window has passed", () => {
    const { store, clock } = makeStore();
    expect(store.claimAlert(10_000)).toBe(true);
    clock.t += 9_999;
    expect(store.claimAlert(10_000)).toBe(false);
    clock.t += 1;
    expect(store.claimAlert(10_000)).toBe(true);
  });

  // Two gatekeeper processes share one database file, which is what the conditional
  // UPDATE coalesces; two stores over the same path stand in for them.
  it("lets only one of two processes on the same database win", () => {
    const path = join(tmpdir(), `gk-alerts-${Date.now()}-${Math.random()}.db`);
    const a = new RequestStore({ path });
    const b = new RequestStore({ path });
    try {
      expect(a.claimAlert(10_000)).toBe(true);
      expect(b.claimAlert(10_000)).toBe(false);
    } finally {
      a.close();
      b.close();
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
  });
});

describe("alerts owed to the plugin", () => {
  const CD = 10_000;
  function onAuto(name = "app") {
    const made = makeStore({ proposalTtlMs: 60_000 });
    made.store.setConnection({
      connectionName: name,
      databaseType: "postgresql",
      databaseName: name,
      readOnly: false,
    });
    made.store.stampAuto(scopeOf(name));
    const read = (sql = "SELECT 1") => made.store.submitNew({ sessionId: "s1", sql });
    return { ...made, read };
  }

  // The plugin alone knows what Auto mode and its load check will decide, so the class the
  // server guesses from the SQL never makes a submission ring on its own.
  it("defers every query, whatever its class, while the plugin reports in", () => {
    const { store, read } = onAuto();
    expect(read("DELETE FROM a").deferred).toBe(true);
    expect(read('SELECT 1 AS "into"').deferred).toBe(true);
    store.stampAuto(null);
    expect(store.releaseAlerts(CD)).toBe("s1");
  });

  it("defers only while the plugin reports in for the request's connection", () => {
    const { store, clock, read } = onAuto();
    expect(read().deferred).toBe(true);
    store.stampAuto(scopeOf("other"));
    expect(read("SELECT 2").deferred).toBe(false);
    store.stampAuto(scopeOf("app"));
    clock.t += AUTO_LIVE_MS;
    expect(read("SELECT 3").deferred).toBe(false);
  });

  // claimNext offers a request with no connection to any plugin, so that plugin covers it too.
  it("defers a request submitted before any connection was reported", () => {
    const { store } = makeStore();
    store.stampAuto(scopeOf("app"));
    expect(store.submitNew({ sessionId: "s1", sql: "SELECT 1" }).deferred).toBe(true);
  });

  it("keeps the first submission's stage on an idempotent replay", () => {
    const { store, read } = onAuto();
    const input = { sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k" };
    expect(store.submitNew(input).deferred).toBe(true);
    store.stampAuto(null);
    expect(store.submitNew(input)).toMatchObject({ created: false, deferred: false });
    expect(read("SELECT 2").deferred).toBe(false);
    expect(store.releaseAlerts(CD)).toBe("s1");
  });

  it("hands a request to a human once, while it still waits for one", () => {
    const { store, read } = onAuto();
    const leased = read().request;
    store.claimNext("p", LEASE, scopeOf("app"));
    expect(store.get(leased.id)?.state).toBe("leased");
    expect(store.handOffAlerts([leased.id], CD)).toBe("s1");
    expect(store.handOffAlerts([leased.id], CD)).toBeNull();

    // Running, or past its deadline, a request no longer waits for anyone.
    const other = onAuto();
    const running = other.read().request;
    const lease = other.store.claimNext("p", LEASE, scopeOf("app"))!;
    other.store.markExecuting(running.id, lease.leaseId!, { source: "automatic" });
    const late = other.read("SELECT 2").request;
    other.clock.t = late.expiresAt;
    expect(other.store.handOffAlerts([running.id, late.id], CD)).toBeNull();
  });

  it("rings once for requests due together, and an alert that just rang serves them", () => {
    const { store, clock, read } = onAuto();
    const a = read().request;
    const b = read("SELECT 2").request;
    expect(store.handOffAlerts([a.id, b.id], CD)).toBe("s1");
    const c = read("SELECT 3").request;
    expect(store.claimAlert(CD)).toBe(false);
    expect(store.handOffAlerts([c.id], CD)).toBeNull();
    clock.t += CD;
    expect(store.handOffAlerts([c.id], CD)).toBeNull();
  });

  it("releases what the plugin stops covering: an older plugin, gone quiet, elsewhere", () => {
    const { store, clock, read } = onAuto();
    read();
    expect(store.releaseAlerts(CD)).toBeNull();
    store.stampAuto(null);
    expect(store.releaseAlerts(CD)).toBe("s1");
    expect(store.releaseAlerts(CD)).toBeNull();

    clock.t += CD;
    store.stampAuto(scopeOf("app"));
    read("SELECT 2");
    clock.t += AUTO_LIVE_MS - 1;
    expect(store.releaseAlerts(CD)).toBeNull();
    clock.t += 1;
    expect(store.releaseAlerts(CD)).toBe("s1");

    clock.t += CD;
    store.stampAuto(scopeOf("app"));
    read("SELECT 3");
    store.stampAuto(scopeOf("other"));
    expect(store.releaseAlerts(CD)).toBe("s1");
  });

  it("reminds once at half life, only a request a human was alerted to", () => {
    const { store, clock, read } = onAuto();
    store.stampAuto(null);
    store.submitNew({ sessionId: "s1", sql: "SELECT 1" });
    clock.t += 29_999;
    expect(store.remindAlerts(CD)).toBe(false);
    clock.t += 1;
    expect(store.remindAlerts(CD)).toBe(true);
    clock.t += CD;
    expect(store.remindAlerts(CD)).toBe(false);

    // Still Auto mode's: queued behind other evaluations, never reminded.
    store.stampAuto(scopeOf("app"));
    read("SELECT 2");
    clock.t += 30_000;
    store.stampAuto(scopeOf("app"));
    expect(store.remindAlerts(CD)).toBe(false);
  });

  // Every Auto mode run taken by long queries: a read still owed at half its life rings anyway,
  // once, and that first alert stands for its reminder.
  it("rings at half life for a read Auto mode still has, then never reminds it", () => {
    const { store, clock, read } = onAuto();
    read();
    clock.t += 29_999;
    store.stampAuto(scopeOf("app"));
    expect(store.releaseAlerts(CD)).toBeNull();
    clock.t += 1;
    expect(store.releaseAlerts(CD)).toBe("s1");
    clock.t += CD;
    expect(store.remindAlerts(CD)).toBe(false);
  });

  it("never lets a reminder swallow the alert of a request arriving right after it", () => {
    const { store, clock } = onAuto();
    store.stampAuto(null);
    store.submitNew({ sessionId: "s1", sql: "SELECT 1" });
    clock.t += 30_000;
    expect(store.remindAlerts(CD)).toBe(true);
    clock.t += 3_000;
    expect(store.claimAlert(CD)).toBe(true);
    // Next to a sound that just rang, a reminder stays quiet, then comes once the window passed.
    store.submitNew({ sessionId: "s1", sql: "SELECT 2" });
    clock.t += 30_000;
    expect(store.claimAlert(CD)).toBe(true);
    expect(store.remindAlerts(CD)).toBe(false);
    clock.t += CD - 1;
    expect(store.remindAlerts(CD)).toBe(false);
    clock.t += 1;
    expect(store.remindAlerts(CD)).toBe(true);
    clock.t += CD;
    expect(store.remindAlerts(CD)).toBe(false);
  });

  it("fails at startup when a column cannot be added, instead of running without it", () => {
    const ctx = createContext();
    try {
      ctx.db.exec("CREATE VIEW alerts AS SELECT 1 AS id, 0 AS last_alert_at");
      expect(() => migrate(ctx.db)).toThrow(/view/i);
    } finally {
      ctx.db.close();
    }
  });

  it("lets only one of two processes ring for the same request", () => {
    const path = join(tmpdir(), `gk-owed-${Date.now()}-${Math.random()}.db`);
    const a = new RequestStore({ path });
    const b = new RequestStore({ path });
    try {
      a.stampAuto(null);
      b.stampAuto(scopeOf("app"));
      const { request, deferred } = a.submitNew({ sessionId: "s1", sql: "SELECT 1" });
      expect(deferred).toBe(true);
      expect(b.handOffAlerts([request.id], CD)).toBe("s1");
      b.stampAuto(null);
      expect(a.releaseAlerts(CD)).toBeNull();
    } finally {
      a.close();
      b.close();
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
  });

  it("reads a request an older server inserted as alerted, and reminds it", () => {
    const ctx = createContext({ now: () => 6_000 });
    try {
      ctx.db.exec(`
        CREATE TABLE requests (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
          session_id TEXT NOT NULL, sql TEXT NOT NULL, intent TEXT, idempotency_key TEXT,
          state TEXT NOT NULL, lease_id TEXT, lease_expires_at INTEGER, plugin_id TEXT,
          decided_at INTEGER, result_json TEXT, policy_json TEXT, expires_at INTEGER NOT NULL,
          connection TEXT);
        CREATE TABLE alerts (id INTEGER PRIMARY KEY CHECK (id = 1),
          last_alert_at INTEGER NOT NULL DEFAULT 0);
        INSERT INTO requests (id, created_at, session_id, sql, state, expires_at)
          VALUES ('old', 1000, 's1', 'SELECT 1', 'pending', 11000);
      `);
      migrate(ctx.db);
      expect(releaseAlerts(ctx, CD)).toBeNull();
      expect(remindAlerts(ctx, CD)).toBe(true);
    } finally {
      ctx.db.close();
    }
  });
});

describe("submitNew", () => {
  it("reports a fresh proposal as created, so it can raise an alert", () => {
    const { store } = makeStore();
    expect(store.submitNew({ sessionId: "s1", sql: "SELECT 1" }).created).toBe(true);
  });

  it("reports an idempotency replay as not created, so a retry raises none", () => {
    const { store } = makeStore();
    const first = store.submitNew({ sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" });
    const again = store.submitNew({ sessionId: "s1", sql: "SELECT 1", idempotencyKey: "k1" });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.request.id).toBe(first.request.id);
  });
});

describe("sensitivity record", () => {
  const sql = { pii: true, value: false, client: false };
  const schema = { pii: false, value: true, client: true };

  it("keeps the record frozen at execution when the result brings a later one", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.resolve(
      c.id,
      c.leaseId!,
      { status: "approved", rows: [], fields: [] },
      undefined,
      schema,
    );
    expect(store.listActivity(null)[0].sensitivity).toEqual(sql);
  });

  it("records a rejection's flags", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.resolve(c.id, c.leaseId!, { status: "rejected", reason: "no" }, undefined, schema);
    expect(store.listActivity(null)[0].sensitivity).toEqual(schema);
  });

  it.each([
    ["the rejection's", schema],
    ["no", undefined],
  ])("keeps %s record when a withdrawn approval ends in a rejection", (_label, record) => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.withdrawExecution(c.id, c.leaseId!);
    store.resolve(c.id, c.leaseId!, { status: "rejected", reason: "no" }, undefined, record);
    expect(store.listActivity(null)[0].sensitivity).toEqual(record);
  });

  it("drops a withdrawn attempt's record when the next attempt carries none", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.withdrawExecution(c.id, c.leaseId!);
    store.markExecuting(c.id, c.leaseId!);
    store.resolve(c.id, c.leaseId!, { status: "approved", rows: [], fields: [] });
    expect(store.listActivity(null)[0].sensitivity).toBeUndefined();
  });
});
