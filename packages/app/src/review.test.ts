import { expect, it } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse";
import { formatted, positional } from "./results";
import { localReviews, nextWaiting, type Review, readable } from "./review";

const row = (id: string, changes: Partial<Review> = {}): Review => ({
  id,
  reference: id,
  profileId: "billing",
  destinationRevision: "now",
  sql: "SELECT 1",
  sessionId: "agent",
  session: null,
  createdAt: 1,
  expiresAt: Date.now() + 60_000,
  ...changes,
});

it("follows approval below, wrapping past expired and executing requests", () => {
  const a = row("a"),
    b = row("b"),
    c = row("c");
  const rows = [a, row("busy", { startedAt: 1 }), row("expired", { expiresAt: 1 }), b, c];
  expect(nextWaiting(rows, a, a.id)).toBe(b);
  expect(nextWaiting(rows, c, c.id)).toBe(a);
  expect(nextWaiting(rows.slice(0, 3), a, a.id)).toBeUndefined();
  expect(nextWaiting(rows, a, c.id)).toBeUndefined();
  expect(nextWaiting(rows, a, "")).toBeUndefined();
  expect(nextWaiting(rows, { ...a, reference: "stale" }, a.id)).toBeUndefined();
});

it("keeps the active profile and revision separate", () => {
  const a = row("a");
  expect(
    localReviews(
      [row("b", { profileId: "other" }), row("c", { destinationRevision: "old" }), a],
      a,
    ),
  ).toEqual([a]);
});

it("only offers single unblocked reads", async () => {
  expect(await loadPgParser()).toBe(true);
  expect(readable("SELECT 1")).toBe(true);
  for (const sql of [
    "SELECT (",
    "SELECT 1; SELECT 1",
    "DROP TABLE sample",
    "UPDATE t SET i=0",
    "SELECT 1\0",
  ]) {
    expect(readable(sql), sql).toBe(false);
  }
});

it("uses separate grid keys even if both columns have the same title", () => {
  const title = { name: "tag", typeOid: 25 };
  const data = {
    fields: [title, title],
    rows: [["=SUM()", null]],
    truncated: true,
    rowCount: null,
  };
  expect(formatted("md", data)).toContain("| tag | tag |");
  expect(formatted("csv", data)).toContain("tag,tag\r\n'=SUM(),");
  expect(JSON.parse(formatted("json", data))).toEqual(data);
  const field = { name: "name", typeOid: 25 };
  expect(
    positional({ fields: [field, field], rows: [[null, "ok"]], truncated: false, rowCount: 1 })
      .rows,
  ).toEqual([{ c0: null, c1: "ok" }]);
});
