import { expect, it } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse";
import { assessment } from "./assessment";
import { formatted, positional } from "./results";
import { afterDecision, localReviews, nextWaiting, type Review, reviewCard } from "./review";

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

it("follows a later arrival on success or decline, never on a failed or background run", () => {
  const executing = row("selected", { createdAt: 2, startedAt: 2 });
  const earlier = row("first"),
    arrival = row("new", { createdAt: 3 });
  const current = [earlier, arrival];
  expect(afterDecision(current, executing, "approved")).toBe(arrival);
  expect(afterDecision([earlier], executing, "rejected")).toBe(earlier);
  expect(afterDecision(current, executing, "failed")).toBeUndefined();
  expect(afterDecision(current, undefined, "approved")).toBeUndefined();
  expect(afterDecision([], executing, "approved")).toBeUndefined();
});

it("uses the current profile's columns, estimates and detection options only", async () => {
  await loadPgParser();
  const relation = {
    name: "invoices",
    schema: "public",
    columns: ["email", "company"],
    indexes: null,
    rows: 2300000,
    rls: false,
    kind: null,
  };
  const options = {
    schemaAccess: false,
    piiFlagging: true,
    clientFlagging: false,
    recentlyResolved: 20,
  };
  const sql = "SELECT * FROM public.invoices";
  const first = assessment(sql, [relation], options);
  expect(first.schema).toMatchObject({ pii: ["email"], client: [] });
  expect(first.loadResult.heavy).toBe(true);
  const expression = assessment(
    sql,
    [{ ...relation, indexes: [{ columns: [null], unique: false }] }],
    options,
  );
  expect(expression.schema?.pii).toEqual(["email"]);
  expect(expression.loadResult.heavy).toBe(true);
  const second = assessment(sql, [{ ...relation, rows: 2 }], {
    ...options,
    piiFlagging: false,
    clientFlagging: true,
  });
  expect(second.schema).toMatchObject({ pii: [], client: ["company"] });
  expect(second.loadResult.heavy).toBe(false);
  expect(assessment(sql, null, options).schema?.complete).toBe(false);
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

it("keeps the scroll check and leaves the read-only restriction to PostgreSQL", async () => {
  expect(await loadPgParser()).toBe(true);
  for (const sql of ["SELECT 1", "SELECT (", "DELETE FROM sample", "UPDATE t SET i=0"]) {
    const html = reviewCard({
      ...row("a", { sql }),
      state: "ready",
      leaseId: "a",
      leaseExpiresAt: 1,
    });
    expect(html).toContain("sql-frame");
    expect(html).toContain("data-approve");
    expect(html).not.toContain("mode is required");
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
