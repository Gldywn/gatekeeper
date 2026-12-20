import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listActivity, readAudit } from "./audit.js";
import { createContext, migrate } from "./db.js";
import {
  cancel,
  claimNext,
  get,
  getForSession,
  markExecuting,
  resolve,
  submit,
  sweep,
} from "./requests.js";
import { heartbeatSession, upsertSession } from "./sessions.js";
import { StoreError, type StoreOptions } from "./types.js";

// The queue's state machine (lease, single attempt, execution_unknown, idempotency, sweep),
// driven through the store's own functions. These cases come from the npm server's store
// suite, where they ran through its facade.
function queue(options: StoreOptions) {
  const ctx = createContext(options);
  migrate(ctx.db);
  return {
    ctx,
    submit: (input: Parameters<typeof submit>[1]) => submit(ctx, input).request,
    get: (id: string) => get(ctx, id),
    getForSession: (id: string, sessionId: string) => getForSession(ctx, id, sessionId),
    cancel: (id: string, sessionId: string) => cancel(ctx, id, sessionId),
    claimNext: (hostId: string, leaseMs: number) => claimNext(ctx, hostId, leaseMs),
    markExecuting: (
      ...args: Parameters<typeof markExecuting> extends [unknown, ...infer R] ? R : never
    ) => markExecuting(ctx, ...args),
    resolve: (...args: Parameters<typeof resolve> extends [unknown, ...infer R] ? R : never) =>
      resolve(ctx, ...args),
    sweep: () => sweep(ctx),
    readAudit: (requestId?: string) => readAudit(ctx, requestId),
    listActivity: (connection: string | null) => listActivity(ctx, connection, 200),
    close: () => ctx.db.close(),
  };
}

function makeStore(overrides: StoreOptions = {}) {
  const clock = { t: 1000 };
  const store = queue({
    now: () => clock.t,
    proposalTtlMs: 10_000,
    maxPendingPerSession: 3,
    ...overrides,
  });
  return { store, clock };
}

const LEASE = 1_000;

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

describe("multi-process (two connections, one file)", () => {
  function tmpDbPath(): string {
    return join(tmpdir(), `gk-mp-${Math.random().toString(36).slice(2)}.db`);
  }
  function cleanup(path: string): void {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${path}${suffix}`, { force: true });
    }
  }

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
    const a = queue({ path, now });
    const b = queue({ path, now });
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
    const a = queue({ path, now });
    const b = queue({ path, now });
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
