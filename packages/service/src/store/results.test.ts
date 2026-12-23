import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toTicket } from "../ticket.js";
import { exportReader, listActivity, readArchive } from "./audit.js";
import { createContext, migrate, type StoreContext } from "./db.js";
import { claimNext, get, resolve, submit, sweep } from "./requests.js";
import type { Destination } from "./types.js";

// Opaque to the service: any bytes of an accepted size stand in for the host's envelope.
const SEALED = Buffer.alloc(64, 7);
const HOME: Destination = { profileId: "home", destinationRevision: "1" };

let ctx: StoreContext;
let clock: number;

beforeEach(() => {
  clock = 1_000;
  ctx = createContext({ now: () => clock, resultTtlMs: 1_000 });
  migrate(ctx.db);
});

afterEach(() => {
  ctx.db.close();
});

function claim(): { id: string; leaseId: string } {
  const { request } = submit(ctx, { sessionId: "s1", sql: "SELECT 1" });
  ctx.db
    .prepare(
      "UPDATE requests SET profile_id = ?, destination_revision = ?, released = 1 WHERE id = ?",
    )
    .run(HOME.profileId, HOME.destinationRevision, request.id);
  const claimed = claimNext(ctx, "p", 30_000, HOME)!;
  return { id: claimed.id, leaseId: claimed.leaseId! };
}

function approve(archive?: Buffer): string {
  const { id, leaseId } = claim();
  resolve(ctx, id, leaseId, {
    status: "approved",
    rows: [{ ok: 1 }],
    fields: [{ name: "ok" }],
    ...(archive ? { archive } : {}),
  });
  return id;
}

describe("kept results", () => {
  it("keeps the sealed rows once the agent's copy is stripped", () => {
    const id = approve(SEALED);
    clock += 1_001;
    sweep(ctx);
    expect(toTicket(get(ctx, id)!, clock - ctx.resultTtl).terminal).toMatchObject({
      purged: true,
      rows: [],
    });
    expect(readArchive(ctx, id, HOME)).toEqual(SEALED);
    expect(listActivity(ctx, HOME)[0]).toMatchObject({ id, kept: true });
  });

  it("keeps an approved result's counts beside it and lists them from there", () => {
    const id = approve(SEALED);
    expect(
      ctx.db.prepare("SELECT row_count, affected_rows FROM requests WHERE id = ?").get(id),
    ).toEqual({
      row_count: 1,
      affected_rows: null,
    });
    // The columns win over result_json, which the activity view no longer parses for them.
    ctx.db
      .prepare("UPDATE requests SET row_count = 5, affected_rows = 2, result_json = ? WHERE id = ?")
      .run(JSON.stringify({ rows: [{ ok: 1 }], fields: [], rowCount: 9 }), id);
    expect(listActivity(ctx, HOME)[0]).toMatchObject({ id, rowCount: 5, affectedRows: 2 });
  });

  it("runs no JSON function over a result whose counts are in their columns", () => {
    const parsed: unknown[] = [];
    // An application function overloads SQLite's own, so every call the activity view makes lands here.
    ctx.db.function("json_valid", (text: unknown) => {
      parsed.push(text);
      return 1;
    });
    const id = approve(SEALED);
    listActivity(ctx, HOME);
    expect(parsed).toEqual([]);
    // A decision from before the columns still has its counts read through result_json.
    ctx.db.prepare("UPDATE requests SET row_count = NULL WHERE id = ?").run(id);
    expect(listActivity(ctx, HOME)[0].rowCount).toBe(1);
    expect(parsed.length).toBeGreaterThan(0);
  });

  it("says nothing is kept for a result sent without its sealed rows", () => {
    const id = approve();
    expect(readArchive(ctx, id, HOME)).toBeNull();
    expect(listActivity(ctx, HOME)[0]).toMatchObject({ id, kept: false });
  });

  it("records neither the decision nor the rows when the rows cannot be written", () => {
    const { id, leaseId } = claim();
    // A row already standing for this id makes the insert fail inside the decision's transaction.
    ctx.db.prepare("INSERT INTO results VALUES (?, ?, 1)").run(id, Buffer.from("stale"));
    expect(() =>
      resolve(ctx, id, leaseId, { status: "approved", rows: [], fields: [], archive: SEALED }),
    ).toThrow();
    expect(get(ctx, id)?.state).toBe("leased");
    expect(ctx.db.prepare("SELECT payload FROM results WHERE request_id = ?").get(id)).toEqual({
      payload: Buffer.from("stale"),
    });
  });

  it("keeps released rows across edits of the same saved profile only", () => {
    const scoped = approve(SEALED);
    const alpha = { profileId: "alpha", destinationRevision: "1" };
    ctx.db.prepare("UPDATE requests SET profile_id = 'alpha' WHERE id = ?").run(scoped);
    expect(readArchive(ctx, scoped, alpha)).toEqual(SEALED);
    expect(readArchive(ctx, scoped, { ...alpha, profileId: "beta" })).toBeNull();
    expect(readArchive(ctx, scoped, { ...alpha, destinationRevision: "2" })).toEqual(SEALED);
    ctx.db.prepare("UPDATE requests SET released = 0 WHERE id = ?").run(scoped);
    expect(readArchive(ctx, scoped, alpha)).toBeNull();
  });

  it("serves nothing for a request that did not complete", () => {
    const { id, leaseId } = claim();
    resolve(ctx, id, leaseId, { status: "rejected" });
    // Only a write around the store could attach rows to a declined request.
    ctx.db.prepare("INSERT INTO results VALUES (?, ?, 1)").run(id, SEALED);
    expect(readArchive(ctx, id, HOME)).toBeNull();
    expect(listActivity(ctx, HOME)[0]).toMatchObject({ id, kept: false });
  });

  it("overwrites what the sweep frees", () => {
    expect(ctx.db.pragma("secure_delete", { simple: true })).toBe(1);
  });
});

it.each(["approved", "failed", "rejected", "expired", "cancelled"])(
  "agrees on automatic approval in history and export for a %s request",
  (state) => {
    const id = approve();
    const approval = { source: "automatic" };
    ctx.db
      .prepare("UPDATE requests SET state = ?, policy_json = ? WHERE id = ?")
      .run(state, JSON.stringify({ approval }), id);
    const expected = state === "approved" || state === "failed" ? approval : undefined;
    expect(listActivity(ctx, HOME)[0].approval).toEqual(expected);
    expect(exportReader(ctx, HOME.profileId)(id).approval).toEqual(expected);
  },
);

describe("who declined", () => {
  it("records a person's decline and serves it back", () => {
    const { id, leaseId } = claim();
    resolve(ctx, id, leaseId, { status: "rejected", reason: "no", declinedBy: "human" });
    expect(listActivity(ctx, HOME)[0]).toMatchObject({ id, reason: "no", declinedBy: "human" });
  });

  it("reads an unknown stored author as not recorded", () => {
    const { id, leaseId } = claim();
    resolve(ctx, id, leaseId, { status: "rejected" });
    ctx.db
      .prepare(`UPDATE requests SET policy_json = '{"declinedBy":"someone"}' WHERE id = ?`)
      .run(id);
    expect(listActivity(ctx, HOME)[0].declinedBy).toBeUndefined();
  });

  it("says a person's reason holds words they typed, and only when it does", () => {
    const typed = claim();
    resolve(ctx, typed.id, typed.leaseId, {
      status: "rejected",
      reason: "Narrow it. The query reads a table without a WHERE clause.",
      declinedBy: "human",
      typedReason: "Narrow it",
    });
    const listed = (id: string) => listActivity(ctx, HOME).find((e) => e.id === id);
    expect(listed(typed.id)).toMatchObject({ declinedBy: "human", reasonTyped: true });
    const hintsOnly = claim();
    resolve(ctx, hintsOnly.id, hintsOnly.leaseId, {
      status: "rejected",
      reason: "The query reads a table without a WHERE clause.",
      declinedBy: "human",
    });
    expect(listed(hintsOnly.id)?.reasonTyped).toBeUndefined();
  });

  it("keeps older combined text in history without attributing it to the person", () => {
    const { id, leaseId } = claim();
    const reason = "Narrow it. The DELETE has no WHERE clause.";
    resolve(ctx, id, leaseId, { status: "rejected", reason, declinedBy: "human" });
    for (const reasonTyped of [undefined, true]) {
      ctx.db
        .prepare("UPDATE requests SET policy_json=? WHERE id=?")
        .run(JSON.stringify({ declinedBy: "human", heavy: true, reasonTyped }), id);
      expect(listActivity(ctx, HOME)[0].reason).toBe(reason);
      expect(toTicket(get(ctx, id)!, 0).terminal).toEqual({ status: "rejected" });
    }
  });
});
