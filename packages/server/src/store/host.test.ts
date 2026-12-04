import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectionScopeKey } from "../connection.js";
import { HostRefusal, RequestStore } from "../store.js";

const LEASE = 30_000;
const APP = { connectionName: "app", databaseType: "postgresql", databaseName: "app" };
const OTHER = {
  connectionName: "crm",
  databaseType: "mysql",
  databaseName: "crm",
  hostKind: "test-host",
};
const APP_SCOPE = connectionScopeKey(APP);

function clocked() {
  const clock = { t: 1_000_000 };
  const store = new RequestStore({ now: () => clock.t });
  return { clock, store };
}

function refusal(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof HostRefusal) return err.code;
    throw err;
  }
}

function generationOf(grant: ReturnType<RequestStore["takeLease"]>): number {
  if (!grant.held) throw new Error("expected the lease");
  return grant.generation;
}

describe("the host lease", () => {
  it("goes to the first host, keeps the other on standby, and resumes under one generation", () => {
    const { clock, store } = clocked();
    const a = store.takeLease("host-aaaa", { connection: APP, name: "First" }, LEASE);
    expect(a).toMatchObject({ held: true, generation: 1, handedOver: true });
    expect(store.takeLease("host-bbbb", { connection: OTHER }, LEASE)).toEqual({ held: false });
    // Lapsed and taken by nobody: the same host carries on, its history untouched.
    clock.t += LEASE + 1;
    expect(store.takeLease("host-aaaa", {}, LEASE)).toMatchObject({
      held: true,
      generation: 1,
      handedOver: false,
    });
  });

  it("waits for the holder's last request lease, whatever its own deadline says", () => {
    const { clock, store } = clocked();
    store.takeLease("host-aaaa", { connection: APP }, LEASE);
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.submit({ sessionId: "s1", sql: "SELECT 2" });
    const read = store.claimNext("host-aaaa", LEASE, APP_SCOPE)!;
    const write = store.claimNext("host-aaaa", LEASE, APP_SCOPE)!;
    store.markExecuting(write.id, write.leaseId!);
    clock.t += 20_000;
    store.renewLease(read.id, read.leaseId!, LEASE);
    store.renewLease(write.id, write.leaseId!, LEASE);
    // The host lease lapsed at +30 s; its requests live until +50 s.
    clock.t += 15_000;
    expect(store.takeLease("host-bbbb", { connection: OTHER }, LEASE)).toEqual({ held: false });
    clock.t += 16_000;
    expect(store.takeLease("host-bbbb", { connection: OTHER }, LEASE)).toMatchObject({
      held: true,
      generation: 2,
    });
    // Re-offered if it never ran, failed if it may have: never run twice.
    expect(store.get(read.id)?.state).toBe("pending");
    expect(store.get(write.id)).toMatchObject({ state: "failed", attemptId: null });
    expect(store.get(write.id)?.result).toEqual({ error: "execution_unknown" });
  });

  it("delays the first grant behind requests a server from before the lease still holds", () => {
    const { clock, store } = clocked();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    store.submit({ sessionId: "s1", sql: "DELETE FROM t" });
    const leased = store.claimNext("plugin_0a1b2c3d4e5f", LEASE)!;
    const running = store.claimNext("plugin_0a1b2c3d4e5f", LEASE)!;
    store.markExecuting(running.id, running.leaseId!);
    expect(store.takeLease("host-aaaa", { connection: APP }, LEASE)).toEqual({
      held: false,
      settling: true,
    });
    clock.t += LEASE + 1;
    expect(generationOf(store.takeLease("host-aaaa", { connection: APP }, LEASE))).toBe(1);
    expect(store.get(leased.id)?.state).toBe("pending");
    expect(store.get(running.id)?.state).toBe("failed");
    expect(store.claimNext("host-aaaa", LEASE, APP_SCOPE)?.id).toBe(leased.id);
    expect(store.claimNext("host-aaaa", LEASE, APP_SCOPE)).toBeNull();
  });

  it("hands the context over with the lease and keeps it on a resume", () => {
    const { clock, store } = clocked();
    store.takeLease("host-aaaa", { connection: APP }, LEASE);
    store.setSchema({ access: true, connectionName: "app", scope: "x", tables: [] });
    store.stampAuto("app-scope");
    clock.t += LEASE + 1;
    // A resume writes no connection: the call carries no generation, so it may be a late one.
    expect(store.takeLease("host-aaaa", { connection: OTHER }, LEASE).held).toBe(true);
    expect(store.getConnection()).toMatchObject(APP);
    expect(store.getSchema()).not.toBeNull();
    clock.t += LEASE + 1;
    store.takeLease("host-bbbb", { connection: OTHER }, LEASE);
    expect(store.getConnection()).toMatchObject(OTHER);
    expect(store.getSchema()).toBeNull();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    // The Auto report was the old holder's: the new request is not held for it.
    expect(store.claimAlert(10_000)).toBe(true);
  });

  it("needs an engine from a new holder, and takes an unnamed connection", () => {
    const { clock, store } = clocked();
    expect(refusal(() => store.takeLease("host-aaaa", {}, LEASE))).toBe("SNAPSHOT_REQUIRED");
    expect(
      refusal(() =>
        store.takeLease("host-aaaa", { connection: { ...APP, databaseType: "" } }, LEASE),
      ),
    ).toBe("SNAPSHOT_REQUIRED");
    expect(store.getConnection()).toBeNull();
    const unnamed = { connectionName: "", databaseType: "sqlite", databaseName: "" };
    expect(store.takeLease("host-aaaa", { connection: unnamed }, LEASE).held).toBe(true);
    expect(store.getConnection()).toMatchObject(unnamed);
    clock.t += LEASE + 1;
    expect(refusal(() => store.takeLease("host-bbbb", {}, LEASE))).toBe("SNAPSHOT_REQUIRED");
    expect(store.getConnection()).toMatchObject(unnamed);
  });

  it("refuses a standby host and a stale generation, A then B then A again", () => {
    const { clock, store } = clocked();
    const first = generationOf(store.takeLease("host-aaaa", { connection: APP }, LEASE));
    clock.t += LEASE + 1;
    const second = generationOf(store.takeLease("host-bbbb", { connection: OTHER }, LEASE));
    expect(refusal(() => store.asHolder("host-aaaa", first, () => 1))).toBe("NOT_HOLDER");
    clock.t += LEASE + 1;
    const third = generationOf(store.takeLease("host-aaaa", { connection: APP }, LEASE));
    expect([first, second, third]).toEqual([1, 2, 3]);
    // A write A queued in its first tenure is turned away, the store untouched.
    expect(
      refusal(() => store.asHolder("host-aaaa", first, () => store.setConnection(OTHER))),
    ).toBe("NOT_HOLDER");
    expect(refusal(() => store.asHolder("host-bbbb", second, () => 1))).toBe("NOT_HOLDER");
    expect(refusal(() => store.asHolder("host-aaaa", null, () => 1))).toBe("NOT_HOLDER");
    expect(store.getConnection()).toMatchObject(APP);
    expect(store.asHolder("host-aaaa", third, () => "done")).toBe("done");
  });

  it("extends the lease from the holder's poll alone, at most every five seconds", () => {
    const { clock, store } = clocked();
    const gen = generationOf(store.takeLease("host-aaaa", { connection: APP }, LEASE));
    clock.t += 4_000;
    store.asHolder("host-aaaa", gen, () => null, LEASE);
    clock.t += LEASE - 4_000 + 1;
    expect(store.context().approvalHost).toBeNull();
    clock.t -= LEASE - 4_000 + 1;
    clock.t += 2_000;
    store.asHolder("host-aaaa", gen, () => null, LEASE);
    clock.t += LEASE - 1;
    expect(store.takeLease("host-bbbb", { connection: OTHER }, LEASE)).toEqual({ held: false });
  });

  it("never shortens a request lease, even when the clock steps back", () => {
    const { clock, store } = clocked();
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const lease = store.claimNext("host-aaaa", LEASE, APP_SCOPE)!;
    clock.t -= 10_000;
    expect(store.renewLease(lease.id, lease.leaseId!, LEASE).leaseExpiresAt).toBe(
      lease.leaseExpiresAt,
    );
    expect(store.get(lease.id)?.leaseExpiresAt).toBe(lease.leaseExpiresAt);
  });

  it("tells standby behind another host apart from requests no host holds any more", () => {
    const { clock, store } = clocked();
    store.takeLease("host-bbbb", { connection: OTHER }, LEASE);
    expect(store.takeLease("host-aaaa", { connection: APP }, LEASE)).toEqual({ held: false });
    // The holder lapsed with nothing of its own in flight; a server from before the lease still
    // holds a request. Nobody is open elsewhere: the caller only waits for that request.
    clock.t += LEASE + 1;
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    expect(store.claimNext("plugin_0a1b2c3d4e5f", LEASE, connectionScopeKey(OTHER))).not.toBeNull();
    expect(store.takeLease("host-aaaa", { connection: APP }, LEASE)).toEqual({
      held: false,
      settling: true,
    });
  });

  it("reads no schema for the connection context", () => {
    const { store } = clocked();
    store.takeLease("host-aaaa", { connection: APP, name: "Beekeeper Studio" }, LEASE);
    store.setSchema({ access: true, connectionName: "app", scope: APP_SCOPE, tables: [] });
    expect(Object.keys(store.context()).sort()).toEqual(["approvalHost", "connection"]);
    expect(store.schemaContext().schema?.scope).toBe(APP_SCOPE);
  });

  it("names the active host while its lease or a request lease of it lives", () => {
    const { clock, store } = clocked();
    expect(store.context().approvalHost).toBeNull();
    store.takeLease("host-aaaa", { connection: APP, name: "Beekeeper Studio" }, LEASE);
    expect(store.context().approvalHost).toBe("Beekeeper Studio");
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const lease = store.claimNext("host-aaaa", LEASE, APP_SCOPE)!;
    clock.t += 20_000;
    store.renewLease(lease.id, lease.leaseId!, LEASE);
    clock.t += 15_000;
    expect(store.context().approvalHost).toBe("Beekeeper Studio");
    clock.t += 16_000;
    expect(store.context().approvalHost).toBeNull();
  });
});

describe("two server processes on one file", () => {
  const path = join(tmpdir(), `gk-host-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  afterEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  });

  it("keeps one holder through a broker replacement and fences the old generation", () => {
    const clock = { t: 1_000_000 };
    const first = new RequestStore({ path, now: () => clock.t });
    const a = generationOf(first.takeLease("host-aaaa", { connection: APP }, LEASE));
    first.submit({ sessionId: "s1", sql: "SELECT 1" });
    const held = first.claimNext("host-aaaa", LEASE, APP_SCOPE)!;
    first.close();
    // The next process takes the port over the same file: the lease and its request survive.
    const second = new RequestStore({ path, now: () => clock.t });
    expect(second.takeLease("host-bbbb", { connection: OTHER }, LEASE)).toEqual({ held: false });
    expect(
      second.asHolder("host-aaaa", a, () => second.listInflight("host-aaaa", APP_SCOPE)),
    ).toHaveLength(1);
    clock.t += LEASE + 1;
    const b = generationOf(second.takeLease("host-bbbb", { connection: OTHER }, LEASE));
    expect(b).toBe(a + 1);
    const third = new RequestStore({ path, now: () => clock.t });
    expect(
      refusal(() => third.asHolder("host-aaaa", a, () => third.renewLease(held.id, "x", LEASE))),
    ).toBe("NOT_HOLDER");
    expect(third.get(held.id)?.state).toBe("pending");
    second.close();
    third.close();
  });
});
