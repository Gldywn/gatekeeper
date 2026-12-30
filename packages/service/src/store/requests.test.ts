import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activityFile } from "../../../ui/src/render/activity-export.js";
import { handOffAlerts, remindAlerts } from "./alerts.js";
import { exportReader, listActivity, readAudit } from "./audit.js";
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
  withdrawExecution,
} from "./requests.js";
import { getSession, heartbeatSession, setSessionLabel, upsertSession } from "./sessions.js";
import { type Destination, StoreError, type StoreOptions } from "./types.js";

// The queue's state machine (lease, single attempt, execution_unknown, idempotency, sweep),
// driven through the store's own functions. Each proposal is released to HOME, as a grant
// would release it, unless the case moves it to another destination.
const HOME: Destination = { profileId: "home", destinationRevision: "1" };

function queue(options: StoreOptions) {
  const ctx = createContext(options);
  migrate(ctx.db);
  const release = (id: string, destination: Destination) =>
    ctx.db
      .prepare(
        "UPDATE requests SET profile_id = ?, destination_revision = ?, released = 1 WHERE id = ?",
      )
      .run(destination.profileId, destination.destinationRevision, id);
  return {
    ctx,
    submit: (input: Parameters<typeof submit>[1]) => {
      const { request } = submit(ctx, input);
      release(request.id, HOME);
      return request;
    },
    get: (id: string) => get(ctx, id),
    getForSession: (id: string, sessionId: string) => getForSession(ctx, id, sessionId),
    cancel: (id: string, sessionId: string) => cancel(ctx, id, sessionId),
    claimNext: (hostId: string, leaseMs: number, destination = HOME) =>
      claimNext(ctx, hostId, leaseMs, destination),
    markExecuting: (
      ...args: Parameters<typeof markExecuting> extends [unknown, ...infer R] ? R : never
    ) => markExecuting(ctx, ...args),
    withdrawExecution: (id: string, leaseId: string) => withdrawExecution(ctx, id, leaseId),
    resolve: (...args: Parameters<typeof resolve> extends [unknown, ...infer R] ? R : never) =>
      resolve(ctx, ...args),
    sweep: () => sweep(ctx),
    readAudit: (requestId: string) => readAudit(ctx, requestId),
    listActivity: (destination = HOME) => listActivity(ctx, destination, 200),
    upsertSession: (input: Parameters<typeof upsertSession>[1]) => upsertSession(ctx, input),
    setSessionLabel: (sessionId: string, label: string) => setSessionLabel(ctx, sessionId, label),
    getSession: (sessionId: string) => getSession(ctx, sessionId),
    scope: release,
    close: () => ctx.db.close(),
  };
}

const scopeOf = (name: string): Destination => ({ profileId: name, destinationRevision: "1" });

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
    store.claimNext("reviewer", LEASE);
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

    const claimed = store.claimNext("reviewer-a", LEASE);
    expect(claimed?.id).toBe(first.id);
    expect(claimed?.state).toBe("leased");
    expect(claimed?.leaseId).toBeTruthy();
    // non-destructive: still present, now leased
    expect(store.get(first.id)?.state).toBe("leased");
  });

  it("returns null when nothing is pending", () => {
    const { store } = makeStore();
    expect(store.claimNext("reviewer-a", LEASE)).toBeNull();
  });

  it("resolves approved with the held lease", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("reviewer-a", LEASE)!;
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
    const claimed = store.claimNext("reviewer-a", LEASE)!;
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
    store.claimNext("reviewer-a", LEASE);
    clock.t += LEASE + 1;
    const reclaimed = store.claimNext("reviewer-b", LEASE);
    expect(reclaimed?.id).toBe(req.id);
    expect(reclaimed?.leaseHolder).toBe("reviewer-b");
  });

  it("never offers a stale card, even when the claim itself releases its lease", () => {
    const { store, clock } = makeStore();
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.claimNext("reviewer-a", LEASE);
    const second = store.submit({ sessionId: "s1", sql: "SELECT 2" });
    clock.t = second.expiresAt + 1;
    expect(store.claimNext("reviewer-b", LEASE)).toBeNull();
    expect(store.get(first.id)?.state).toBe("expired");
    expect(store.get(second.id)?.state).toBe("expired");
  });

  it("fails an execution whose lease expired as execution_unknown", () => {
    const { store, clock } = makeStore();
    const req = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("reviewer-a", LEASE)!;
    store.markExecuting(claimed.id, claimed.leaseId!);
    clock.t += LEASE + 1;
    store.sweep();
    const after = store.get(req.id);
    expect(after?.state).toBe("failed");
    expect(after?.result).toEqual({ error: "execution_unknown" });
    // it must NOT be re-offered
    expect(store.claimNext("reviewer-b", LEASE)).toBeNull();
  });

  it("rejects lease operations once the lease has expired, before any sweep", () => {
    const { store, clock } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const claimed = store.claimNext("reviewer-a", LEASE)!;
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
    const claimed = store.claimNext("reviewer-a", LEASE)!;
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
    const entry = store.listActivity().find((e) => e.id === req.id);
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

  it("retains approval attribution when result rows expire", () => {
    const { store, clock } = makeStore({ resultTtlMs: 100 });
    const request = store.submit({ sessionId: "s1", sql: "SELECT quantity FROM public.products" });
    const lease = store.claimNext("reviewer", LEASE)!;
    const approval = { source: "automatic" as const };
    store.markExecuting(request.id, lease.leaseId!, approval);
    store.resolve(request.id, lease.leaseId!, {
      status: "approved",
      rows: [{ quantity: 4 }],
      fields: [],
    });
    clock.t += 200;
    store.sweep();
    expect(store.get(request.id)?.result).toEqual({ purged: true, rowCount: 1 });
    expect(store.listActivity()[0].approval).toEqual(approval);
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
    expect(store.listActivity()[0]).toMatchObject({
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

describe("listActivity", () => {
  it("returns terminal requests newest-first, destination-scoped, with no row data", () => {
    const { store, clock } = makeStore();
    const prod = scopeOf("prod");
    store.upsertSession({ sessionId: "s1", harness: "claude-code", project: "gatekeeper" });

    // Approved: rows carry secrets that must never reach the activity feed.
    const approved = store.submit({
      sessionId: "s1",
      sql: "SELECT email FROM users",
      intent: "peek",
    });
    store.scope(approved.id, prod);
    const ca = store.claimNext("p", LEASE, prod)!;
    store.resolve(ca.id, ca.leaseId!, {
      status: "approved",
      rows: [{ email: "alice@example.com" }, { email: "bob@example.com" }],
      fields: [{ name: "email" }],
    });

    // Rejected with a human reason.
    clock.t += 10;
    const rejected = store.submit({ sessionId: "s1", sql: "DELETE FROM users", intent: "cleanup" });
    store.scope(rejected.id, prod);
    const cr = store.claimNext("p", LEASE, prod)!;
    store.resolve(cr.id, cr.leaseId!, { status: "rejected", reason: "not read-only" });

    // Failed with an engine error.
    clock.t += 10;
    const failed = store.submit({ sessionId: "s1", sql: "SELECT * FROM missing" });
    store.scope(failed.id, prod);
    const cf = store.claimNext("p", LEASE, prod)!;
    store.resolve(cf.id, cf.leaseId!, { status: "failed", error: "relation does not exist" });

    // A still-pending request is not terminal and must not appear.
    store.scope(store.submit({ sessionId: "s1", sql: "SELECT 1" }).id, prod);

    // A terminal request on another destination must not appear.
    const other = scopeOf("other");
    const elsewhere = store.submit({ sessionId: "s1", sql: "SELECT 9" });
    store.scope(elsewhere.id, other);
    const ce = store.claimNext("p", LEASE, other)!;
    store.resolve(ce.id, ce.leaseId!, { status: "rejected", reason: "no" });

    // Nor a request declined while it waited for a grant, which never released it.
    const waited = store.submit({ sessionId: "s1", sql: "SELECT 8" });
    store.scope(waited.id, prod);
    store.ctx.db
      .prepare("UPDATE requests SET released = 0, state = 'rejected', decided_at = ? WHERE id = ?")
      .run(clock.t, waited.id);

    const activity = store.listActivity(prod);
    // Newest-first; the pending and the other-destination entries are excluded.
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
    const prod = scopeOf("prod");
    store.scope(store.submit({ sessionId: "s1", sql: "SELECT ssn FROM people" }).id, prod);
    const c = store.claimNext("p", LEASE, prod)!;
    store.resolve(c.id, c.leaseId!, {
      status: "approved",
      rows: [{ ssn: "123-45-6789" }],
      fields: [{ name: "ssn" }],
    });
    clock.t += 1_001;
    store.sweep(); // strips the rows, leaving an approved-but-purged terminal
    const entry = store.listActivity(prod)[0];
    expect(entry.state).toBe("approved");
    expect(entry.rowCount).toBe(1);
    expect(JSON.stringify(entry)).not.toContain("123-45-6789");
  });
});

describe("sensitivity record", () => {
  const sql = { pii: true, value: false, client: false };

  it("reopens recorded flags without inferring missing ones from the SQL", ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "audit-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "history.db");
    const { store, clock } = makeStore({ path });
    for (const flags of [{ ...sql, client: true }, undefined]) {
      store.submit({
        sessionId: "review",
        sql: "SELECT salary, company_name FROM public.customers WHERE id = 42",
        intent: "Review pay",
      });
      const request = store.claimNext("p", LEASE)!;
      store.markExecuting(request.id, request.leaseId!, undefined, flags);
      store.resolve(request.id, request.leaseId!, { status: "approved", rows: [], fields: [] });
      clock.t++;
    }
    const before = store.listActivity();
    expect(before).toHaveLength(2);
    expect(before[0].sensitivity).toBeUndefined();
    expect(before[1].sensitivity).toEqual({ ...sql, client: true });
    store.close();
    const reopened = makeStore({ path, now: () => clock.t }).store;
    onTestFinished(() => {
      reopened.close();
    });
    reopened.submit({ sessionId: "review", sql: before[0].sql, intent: "Review pay" });
    const request = reopened.claimNext("p", LEASE)!;
    reopened.markExecuting(request.id, request.leaseId!, undefined, {
      marks: ["client_data"],
      check: {
        model: "demo",
        name: "Demo",
        policy: "v1",
        concerns: ["personal_disclosure", "organization_disclosure", "future_id"],
      },
    });
    reopened.resolve(request.id, request.leaseId!, { status: "approved", rows: [], fields: [] });
    const entries = reopened.listActivity();
    expect(entries.slice(1)).toEqual(before);
    const load = exportReader(reopened.ctx, HOME);
    for (const format of ["md", "csv", "json"] as const) {
      const file = [
        ...activityFile(format, entries, "Demo", load, { locale: "en-US", timeZone: "UTC" }),
      ].join("");
      expect(file).toContain("Permissions: Company data");
      expect(file).toContain("Demo: Company data");
      expect(file).toContain("Demo: future_id");
      expect(file.match(/Personal data/g)).toHaveLength(2);
    }
  });

  it("keeps the record made at approval through the result", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.resolve(c.id, c.leaseId!, { status: "approved", rows: [], fields: [] });
    expect(store.listActivity()[0].sensitivity).toEqual(sql);
  });

  it("drops a withdrawn approval's record when it ends in a rejection", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.withdrawExecution(c.id, c.leaseId!);
    store.resolve(c.id, c.leaseId!, { status: "rejected", reason: "no" });
    expect(store.listActivity()[0].sensitivity).toBeUndefined();
  });

  it("drops a withdrawn attempt's record when the next attempt carries none", () => {
    const { store } = makeStore();
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    const c = store.claimNext("p", LEASE)!;
    store.markExecuting(c.id, c.leaseId!, undefined, sql);
    store.withdrawExecution(c.id, c.leaseId!);
    store.markExecuting(c.id, c.leaseId!);
    store.resolve(c.id, c.leaseId!, { status: "approved", rows: [], fields: [] });
    expect(store.listActivity()[0].sensitivity).toBeUndefined();
  });
});

describe("desktop alerts", () => {
  const CD = 10_000;

  // A fresh alert claims the alert window as the app's hand-off does; a reminder keeps its own.
  it("never lets a reminder swallow the alert of a request arriving right after it", () => {
    const { store, clock } = makeStore({ proposalTtlMs: 60_000 });
    const handOff = (sql: string) => {
      const { id } = store.submit({ sessionId: "s1", sql });
      store.ctx.db.prepare("UPDATE requests SET alert_stage = 0 WHERE id = ?").run(id);
      return handOffAlerts(store.ctx, [id], CD) === id && id;
    };
    const first = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    clock.t += 30_000;
    expect(remindAlerts(store.ctx, CD)).toBe(first.id);
    clock.t += 3_000;
    const fresh = handOff("SELECT fresh");
    expect(fresh).toBeTruthy();
    // Next to a sound that just rang, a reminder stays quiet, then comes once the window passed.
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    clock.t += 30_000;
    expect(handOff("SELECT fresher")).toBeTruthy();
    expect(remindAlerts(store.ctx, CD)).toBeNull();
    clock.t += CD - 1;
    expect(remindAlerts(store.ctx, CD)).toBeNull();
    clock.t += 1;
    expect(remindAlerts(store.ctx, CD)).toBe(fresh);
    clock.t += CD;
    expect(remindAlerts(store.ctx, CD)).toBeNull();
  });
});

describe("migration", () => {
  const objects = (ctx: ReturnType<typeof createContext>) =>
    ctx.db
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { type: string; name: string }[];

  it("fails at startup when a step cannot apply, instead of running without it", () => {
    const ctx = createContext();
    try {
      ctx.db.exec("CREATE VIEW alerts AS SELECT 1 AS id, 0 AS last_alert_at");
      expect(() => migrate(ctx.db)).toThrow(/view/i);
      // The failed step leaves neither part of the schema nor a version behind.
      expect(ctx.db.pragma("user_version", { simple: true })).toBe(0);
      expect(objects(ctx)).toEqual([{ type: "view", name: "alerts" }]);
    } finally {
      ctx.db.close();
    }
  });

  it("creates only the service's own tables, once, and records the version", () => {
    const ctx = createContext();
    try {
      migrate(ctx.db);
      const created = objects(ctx);
      migrate(ctx.db);
      expect(objects(ctx)).toEqual(created);
      expect(ctx.db.pragma("user_version", { simple: true })).toBe(9);
      expect(created.filter((o) => o.type === "table").map((o) => o.name)).toEqual([
        "alerts",
        "ask_questions",
        "audit",
        "conversations",
        "feedback_drafts",
        "feedback_receipts",
        "grants",
        "last_activation",
        "messages",
        "permission_proposals",
        "permissions",
        "recommendations",
        "registrations",
        "request_targets",
        "requests",
        "results",
        "schema_hint_closed",
        "schema_hints",
        "sessions",
      ]);
      expect(ctx.db.prepare("SELECT verdict, access, armed_mode FROM requests").all()).toEqual([]);
    } finally {
      ctx.db.close();
    }
  });

  // An older store, as a released version left it: without the decision facts, and at version 1
  // also without the feedback tables.
  const older = (ctx: ReturnType<typeof createContext>, version: 1 | 2) => {
    migrate(ctx.db);
    ctx.db.exec(`DROP TABLE last_activation;
      DROP TABLE schema_hints; DROP TABLE ask_questions; DROP TABLE messages; DROP TABLE conversations; DROP INDEX idx_ask_errors;
      DROP INDEX idx_ask_sessions; DROP INDEX idx_ask_told; ALTER TABLE requests DROP COLUMN told;
      ALTER TABLE sessions DROP COLUMN conversation_id; ALTER TABLE requests DROP COLUMN withheld;
      DROP TABLE schema_hint_closed; ALTER TABLE requests DROP COLUMN verdict; ALTER TABLE requests DROP COLUMN access;
      ALTER TABLE requests DROP COLUMN armed_mode`);
    if (version === 1) ctx.db.exec("DROP TABLE feedback_drafts; DROP TABLE feedback_receipts");
    ctx.db.pragma(`user_version = ${version}`);
  };

  it("upgrades a version 1 store with a pending request through all later steps", () => {
    const ctx = createContext();
    try {
      older(ctx, 1);
      const { request } = submit(ctx, { sessionId: "s", sql: "DELETE FROM t" });
      migrate(ctx.db);
      expect(ctx.db.pragma("user_version", { simple: true })).toBe(9);
      expect(ctx.db.prepare("SELECT count(*) FROM feedback_drafts").pluck().get()).toBe(0);
      expect(ctx.db.prepare("SELECT sql, verdict, access, armed_mode FROM requests").get()).toEqual(
        { sql: "DELETE FROM t", verdict: null, access: null, armed_mode: null },
      );
      expect(get(ctx, request.id)?.state).toBe("pending");
    } finally {
      ctx.db.close();
    }
  });

  it("adds the decision facts to a version 2 store and keeps its feedback drafts", () => {
    const ctx = createContext();
    try {
      older(ctx, 2);
      ctx.db.exec(`INSERT INTO feedback_drafts (agent, kind, title, description)
        VALUES ('agent', 'bug', 'Title', 'Description')`);
      const { request } = submit(ctx, { sessionId: "s", sql: "UPDATE t SET v = 1" });
      migrate(ctx.db);
      expect(ctx.db.pragma("user_version", { simple: true })).toBe(9);
      expect(ctx.db.prepare("SELECT title FROM feedback_drafts").pluck().all()).toEqual(["Title"]);
      expect(ctx.db.prepare("SELECT verdict, access, armed_mode FROM requests").get()).toEqual({
        verdict: null,
        access: null,
        armed_mode: null,
      });
      expect(get(ctx, request.id)?.state).toBe("pending");
    } finally {
      ctx.db.close();
    }
  });

  it("refuses a store from before schema versions or from a newer version, unchanged", () => {
    for (const [setup, version] of [
      ["CREATE TABLE requests (id TEXT PRIMARY KEY, connection TEXT)", 0],
      ["PRAGMA user_version = 10", 10],
      ["PRAGMA user_version = 99", 99],
    ] as const) {
      const ctx = createContext();
      try {
        ctx.db.exec(setup);
        const before = objects(ctx);
        expect(() => migrate(ctx.db)).toThrow(`Unsupported queue schema version ${version}.`);
        expect(objects(ctx)).toEqual(before);
        expect(ctx.db.pragma("user_version", { simple: true })).toBe(version);
      } finally {
        ctx.db.close();
      }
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
      const first = a.claimNext("reviewer-a", 1000);
      const second = b.claimNext("reviewer-b", 1000);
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
      const held = a.claimNext("reviewer-a", 1000)!;
      clock.t += 1001; // a's lease expires
      b.sweep(); // b re-offers it
      const reclaimed = b.claimNext("reviewer-b", 1000)!;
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
