import { expect, it, vi } from "vitest";
import { registerEngines } from "../../sql/src/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { agents, history, profiles, session } from "../preview/fixtures";
import { sessionNumbers } from "./access";
import { assessment } from "./assessment";
import { historyList } from "./history";
import { type ConnectionMode, connectionMark, nextCheck } from "./modes";
import { positional } from "./result-row";
import { formatted } from "./results";
import {
  afterDecision,
  approvalCue,
  approvalMoved,
  autoChecks,
  changeRequests,
  correctionDrafts,
  holdApproval,
  judging,
  localReviews,
  nextWaiting,
  pendingRefresh,
  type Review,
  reviewCard,
  setApproval,
  toRead,
} from "./review";

registerEngines({ postgresql: pgEngine });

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

it("keeps only the correction and selection when a mode change replaces approval", () => {
  const notes = correctionDrafts();
  const request = row("a");
  const changed = { ...request, reference: "new" };
  const text = {
    value: "Please check the total",
    selectionStart: 2,
    selectionEnd: 6,
    selectionDirection: "backward" as const,
  };
  const input = { ...text, focus: vi.fn() };
  notes.save(request, [changed], input);
  notes.prune([row("b"), changed]);
  expect(notes.has(changed)).toBe(true);
  for (const other of [
    { profileId: "other" },
    { destinationRevision: "later" },
    { id: "b" },
    { sessionId: "next" },
    { createdAt: 2 },
    { sql: "SELECT 2" },
  ])
    expect(notes.take({ ...request, ...other })).toBeUndefined();
  expect(notes.take(changed)).toEqual(text);
  expect(notes.take(changed)).toBeUndefined();
  for (const next of [
    [],
    [row("a", { expiresAt: 1 })],
    [row("a", { startedAt: 1 })],
    [row("a", { destinationRevision: "later" })],
  ]) {
    notes.save(request, [request], input);
    notes.prune(next);
    notes.save(request, next, input);
    expect(notes.has(request)).toBe(false);
  }
});

it("lets the press finish before late inspection replaces a waiting card", () => {
  let pressed = true;
  const card = {
    dataset: { card: "a" },
    querySelector: (selector: string) =>
      pressed && selector === ".dbar button:active" ? {} : null,
  };
  const queue = { querySelector: () => card } as unknown as HTMLElement;
  const pane = { scrollTop: 0 } as HTMLElement;
  expect(pendingRefresh(queue, pane, row("a"))).toBe("defer");
  expect(pendingRefresh(queue, pane, row("b"))).toBeUndefined();
  expect(pendingRefresh(queue, pane, row("a", { startedAt: 1 }))).toBeUndefined();
  pressed = false;
  expect(pendingRefresh(queue, pane, row("a"))).toHaveProperty("restore");
});

it("restores both scroll positions after inspection even without a draft", () => {
  const pane = { scrollTop: 150 } as HTMLElement;
  const sql = { scrollTop: 85 };
  const card = {
    dataset: { card: "a" },
    querySelector: (selector: string) => (selector === ".sql" ? sql : null),
  };
  const fresh = { scrollTop: 0 };
  const queue = {
    querySelector: (selector: string) => (selector === ".card .sql" ? fresh : card),
  } as unknown as HTMLElement;
  const keep = pendingRefresh(queue, pane, row("a"));
  if (!keep || keep === "defer") throw Error();
  expect(keep.draft).toBeNull();
  pane.scrollTop = 0;
  keep.restore();
  expect([pane.scrollTop, fresh.scrollTop]).toEqual([150, 85]);
});

it("explains the automatic hold and restores the scroll cue only for unread SQL", () => {
  const described = () => {
    const attrs = new Map<string, string>();
    return {
      getAttribute: attrs.get.bind(attrs),
      setAttribute: attrs.set.bind(attrs),
      removeAttribute: attrs.delete.bind(attrs),
    } as unknown as HTMLButtonElement;
  };
  const button = described();
  const sql = described();
  const cue = { id: "gate-a", hidden: false, style: { visibility: "" } } as HTMLElement;
  const update = (owned: boolean, endSeen: boolean) => {
    approvalCue(button, sql, cue, owned, endSeen);
    return [
      button.getAttribute("aria-describedby"),
      sql.getAttribute("aria-describedby"),
      cue.style.visibility,
    ];
  };
  expect(update(true, false)).toEqual(["auto-evaluation", undefined, "hidden"]);
  expect(update(false, false)).toEqual(["gate-a", "gate-a", ""]);
  expect(update(true, true)).toEqual(["auto-evaluation", undefined, "hidden"]);
  expect(update(false, true)).toEqual([undefined, undefined, "hidden"]);
});

const checking = { model: "test", name: "Test", automatic: true };
it("waits for a confirmed takeover and ignores an older automatic snapshot", async () => {
  const requests = changeRequests();
  const first = row("a", { judging: checking });
  const second = row("b", { judging: checking });
  const invoke = vi.fn(async () => true);
  const taken = requests.takeOver(first.reference, invoke);
  expect(invoke).toHaveBeenCalledWith("review", {
    decision: "takeOver",
    reference: first.reference,
  });
  requests.apply([first, second]);
  expect(judging(first)?.automatic).toBe(true);
  expect(await taken).toBe(true);
  for (const snapshot of [first, row("a", { judging: checking })]) {
    requests.apply([snapshot, second]);
    expect(judging(snapshot)).toEqual({ ...checking, automatic: false });
    expect(judging(second)?.automatic).toBe(true);
  }
  const verdict = row("a", { decision: { ...checking, concerns: ["identity"] } });
  requests.apply([verdict]);
  expect(verdict.decision?.concerns).toEqual(["identity"]);
});

it("tells a run that won from a takeover that failed, and withdraws nothing for either", async () => {
  const requests = changeRequests();
  const waiting = row("a", { judging: checking });
  const untouched = () => {
    requests.apply([waiting]);
    expect(judging(waiting)?.automatic).toBe(true);
  };
  expect(await requests.takeOver(waiting.reference, async () => false)).toBe(false);
  untouched();
  for (const invoke of [async () => null, () => Promise.reject(Error())]) {
    await expect(requests.takeOver(waiting.reference, invoke)).rejects.toThrow();
    untouched();
  }
});

it("delays only the visible check, once for a batch, and forgets quick or cancelled reads", () => {
  vi.useFakeTimers();
  try {
    const draw = vi.fn();
    const checks = autoChecks(draw);
    const rows = Array.from({ length: 5 }, (_, i) => row(String(i), { judging: checking }));
    const first = rows[0]!;
    checks.update(rows);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(159);
    expect(checks.visible(first)).toBe(false);
    checks.update([]);
    vi.advanceTimersByTime(1);
    expect(draw).not.toHaveBeenCalled();
    checks.update(rows);
    vi.advanceTimersByTime(160);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(rows.every(checks.visible)).toBe(true);
    checks.update(rows.slice(1));
    expect(checks.visible(first)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    checks.update([]);
    expect(rows.some(checks.visible)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a check on time however often the window reads", () => {
  vi.useFakeTimers();
  try {
    const checks = autoChecks(vi.fn());
    const read = row("a", { judging: checking });
    for (let i = 0; i < 4; i++) {
      checks.update([read]);
      vi.advanceTimersByTime(50);
    }
    expect(checks.visible(read)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["model unavailable", { decision: { ...checking, concerns: null } }],
  ["Auto mode disabled", { judging: { ...checking, automatic: false } }],
  ["connection disabled without a verdict", { judging: undefined }],
  [
    "function hold",
    { decision: { ...checking, concerns: [] }, hold: { kind: "function", name: null } },
  ],
] as const)("returns Approve on the first snapshot after %s", (_, changes) => {
  const button = { disabled: false, toggleAttribute: vi.fn() } as unknown as HTMLButtonElement;
  setApproval(button, row("a", { judging: checking }), false);
  expect(button.disabled).toBe(true);
  expect(button.toggleAttribute).toHaveBeenLastCalledWith("data-owned", true);
  const next = row("a", changes as Partial<Review>);
  setApproval(button, next, false);
  expect(button.disabled).toBe(false);
  expect(button.toggleAttribute).toHaveBeenLastCalledWith("data-owned", false);
  setApproval(button, next, true);
  expect(button.disabled).toBe(true);
});

it.each([
  ["service stops", []],
  ["agent cancels one read", [row("b")]],
] as const)("drops the old approval hold when the %s", (_, remaining) => {
  vi.useFakeTimers();
  try {
    const checks = autoChecks(vi.fn());
    const previous = row("a", { judging: checking });
    checks.update([previous]);
    vi.advanceTimersByTime(160);
    expect(checks.visible(previous)).toBe(true);
    checks.update([...remaining]);
    expect(checks.visible(previous)).toBe(false);
    const next = remaining[0] ?? row("a", { reference: "new claim" });
    const button = { disabled: true, toggleAttribute: vi.fn() } as unknown as HTMLButtonElement;
    setApproval(button, next, false);
    expect(button.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("ignores a stale judge on an expired, decided or running request", () => {
  for (const change of [
    { expiresAt: 1 },
    { startedAt: 1 },
    { decision: { ...checking, concerns: [] } },
  ])
    expect(judging(row("a", { judging: checking, ...change }))).toBeUndefined();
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

it("ignores only the movement explained by scrolling when another request settles", () => {
  const button = { top: 500, left: 80 };
  const next = { ...button, top: 480 };
  expect(approvalMoved(button, next, 20)).toBe(false);
  expect(approvalMoved(button, { ...next, top: 300 }, 20)).toBe(true);
  expect(approvalMoved(button, next, 0)).toBe(true);
  expect(approvalMoved(button, button, 0)).toBe(false);
  // At the foot of the pane it stays, or follows only the end of the scroll.
  expect(approvalMoved(button, button, 20)).toBe(false);
  expect(approvalMoved(button, { ...next, top: 490 }, 20)).toBe(false);
  expect(approvalMoved(button, { ...next, top: 510 }, 20)).toBe(true);
  expect(approvalMoved(button, { ...next, top: 520 }, -20)).toBe(false);
  expect(approvalMoved(button, { ...next, left: 60 }, 20)).toBe(true);
});

it("finds something new to read only in what a check adds", () => {
  const card = { schema: { tables: [], pii: [], client: [], complete: true } };
  const adds = (from: Partial<Review>, to: Partial<Review>) => {
    const before = toRead(row("a", from), card);
    return [...toRead(row("a", to), card)].some((item) => !before.has(item));
  };
  const hit = { schema: "public", table: "orders", property: "client_data" as const };
  const nothing = { unresolved: false, hits: [] };
  const clear = { model: "m", name: "M", concerns: [] };
  expect(adds({}, { permissions: { ...nothing, refreshing: true } })).toBe(false);
  expect(adds({ permissions: { ...nothing, refreshing: true } }, { permissions: nothing })).toBe(
    false,
  );
  expect(adds({}, { facts: [], decision: clear })).toBe(false);
  expect(adds({ permissions: { unresolved: false, hits: [hit] } }, { permissions: nothing })).toBe(
    false,
  );
  for (const change of [
    { permissions: { unresolved: false, hits: [hit] } },
    { permissions: { unresolved: true, hits: [] } },
    { hold: { kind: "relation", name: "orders" } },
    { decision: { ...clear, concerns: ["identity"] } },
    { decision: { ...clear, concerns: null } },
    { reference: "another" },
  ] as Partial<Review>[])
    expect(adds({}, change)).toBe(true);
  // A run that comes back to the person is a new decision.
  expect(adds({ startedAt: 1 }, {})).toBe(true);
  const personal = { schema: { ...card.schema, pii: ["email"] } };
  expect(toRead(row("a"), personal).size).toBe(toRead(row("a"), card).size + 1);
  expect(toRead(row("a"), card, { protection: false })).not.toEqual(
    toRead(row("a"), card, { protection: "Read-only connection is on." }),
  );
});

it("holds an arrived request or an advanced change until 800 ms after paint and cancels on redraw", () => {
  vi.useFakeTimers();
  let paint!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    paint = fn;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  try {
    const resume = vi.fn();
    expect(holdApproval(row("a", { verdict: "read" }), "a", false, resume)).toBeUndefined();
    expect(holdApproval(row("a", { verdict: "write" }), "b", true, resume)).toBeUndefined();
    for (const [verdict, arrived] of [
      ["write", false],
      ["destructive", false],
      ["unknown", false],
      ["read", true],
      ["write", true],
    ] as const) {
      const current = row("a", { verdict });
      const cancel = holdApproval(current, "a", arrived, resume)!;
      paint(0);
      cancel();
      const wait: { ms: number; until?: number } = { ms: 800 };
      holdApproval(current, "a", arrived, resume, wait);
      vi.advanceTimersByTime(900);
      // A redraw before the first paint has nothing to subtract.
      expect(wait.until).toBeUndefined();
      paint(0);
      expect(wait.until).toBe(performance.now() + 800);

      vi.advanceTimersByTime(799);
      expect(resume).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(resume).toHaveBeenCalledTimes(1);
      resume.mockClear();
    }
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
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

it("always flags personal and client columns independently of the load estimate", async () => {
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
  const sql = "SELECT * FROM public.invoices";
  const first = assessment(sql, [relation]);
  expect(first.schema).toMatchObject({ pii: ["email"], client: ["company"] });
  expect(first.loadResult.heavy).toBe(true);
  const expression = assessment(sql, [
    { ...relation, indexes: [{ columns: [null], unique: false }] },
  ]);
  expect(expression.schema?.pii).toEqual(["email"]);
  expect(expression.loadResult.heavy).toBe(true);
  const second = assessment(sql, [{ ...relation, rows: 2 }]);
  expect(second.schema).toMatchObject({ pii: ["email"], client: ["company"] });
  expect(second.loadResult.heavy).toBe(false);
  expect(assessment(sql, null).schema?.complete).toBe(false);
});

it("holds the claim label and session numbers through rename, reorder and disconnect", () => {
  const [agent] = agents(profiles());
  const live = (id: string, label = "Quarterly revenue") => ({
    ...agent.sessions[0],
    sessionId: id,
    label,
  });
  const pending = ["a", "b", "c"].map((id) =>
    row(id, {
      sessionId: id,
      session: { ...session(0), sessionId: id, sessionLabel: "Quarterly revenue" },
    }),
  );
  const { numbers, refresh } = sessionNumbers();
  refresh([{ ...agent, sessions: [live("a"), live("b"), live("c")] }], pending);
  expect([...numbers.values()]).toEqual([1, 2, 3]);
  refresh([{ ...agent, sessions: [live("c"), live("b", "Changed")] }], pending);
  const claims = localReviews(pending, pending[0], numbers);
  expect(claims.map((c) => c.session?.sessionNumber)).toEqual([1, 2, 3]);
  expect(claims[1].session?.sessionLabel).toBe("Quarterly revenue");
  expect(reviewCard(claims[1])).toContain('<span class="sr-only">b </span>Requested');
  refresh([], pending.slice(1));
  expect([...numbers.values()]).toEqual([2, 3]);
  refresh([], []);
  expect(numbers.size).toBe(0);
  refresh([], [...pending].reverse());
  expect(pending.map((r) => numbers.get(r.sessionId))).toEqual([1, 2, 3]);
  refresh(
    [
      { ...agent, sessions: [live("x")] },
      { ...agent, name: "Claude Code 2", sessions: [live("y", "Quarterly  revenue")] },
    ],
    [],
  );
  expect([...numbers.values()]).toEqual([4, 5]);
});

it("refreshes older decisions after a rename and disconnect between polls", async () => {
  const list = profiles();
  const [older, recent] = history(list);
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ page: [recent, older], more: false })
    .mockResolvedValueOnce({
      page: [{ ...recent, id: "newest" }, recent],
      more: true,
      labelRevision: "changed",
    })
    .mockResolvedValueOnce([{ sessionId: older.sessionId, label: "Renamed" }])
    .mockResolvedValueOnce({ page: [recent], more: true, labelRevision: "changed" });
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  try {
    const trail = historyList(
      new EventTarget() as HTMLElement,
      { ...list[0], settings: { ...list[0].settings, recentlyResolved: 1 } },
      () => older.id,
    );
    expect(older.project).toBe("Claude Code");
    await trail.refresh(new Map());
    expect(trail.find(older.id)?.sessionLabel).toBe(older.sessionLabel);
    await trail.refresh(new Map());
    expect(trail.find(older.id)?.sessionLabel).toBe("Renamed");
    expect(invoke.mock.calls[2][1].labelsFor).toContain(older.id);
    await trail.refresh(new Map());
    expect(invoke).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllGlobals();
  }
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

it("leaves out a request decided after the host was read", () => {
  const a = row("a");
  expect(localReviews([row("b"), a], a, undefined, (id) => id === "b")).toEqual([a]);
});

it("keeps the scroll check for every approvable class", async () => {
  expect(await loadPgParser()).toBe(true);
  for (const sql of ["SELECT 1", "SELECT (", "DELETE FROM sample", "UPDATE t SET i=0"]) {
    const html = reviewCard(
      {
        ...row("a", { sql }),
      },
      { mode: "destructive" },
    );
    expect(html).toContain("sql-frame");
    expect(html).toContain("data-approve");
    expect(html).not.toContain("mode is required");
  }
});

it("requires a fresh approval within the armed mode, including the second click for unknown SQL", () => {
  const card = { ...row("a"), leaseId: "a", leaseExpiresAt: 1, state: "ready" as const };
  for (const mode of ["read", "write", "destructive"] as const) {
    for (const verdict of ["read", "write", "destructive", "unknown"] as const) {
      const html = reviewCard(card, { mode, verdict });
      expect(html).not.toContain("approve-more");
      const timed = reviewCard(card, { mode, verdict }, false, 5);
      expect(timed).toContain('aria-label="More approval options"');
      expect(timed.match(/data-approve=/g)).toHaveLength(1);
      expect(timed).toMatch(/class="btn approve-more[^"]*"[^>]*disabled/);
      const allowed =
        verdict === "unknown" || verdict === "read" || mode === "destructive" || mode === verdict;
      expect(html.includes("sql-frame")).toBe(allowed);
      if (verdict === "unknown") {
        expect(html).toContain("unread-alert");
        expect(html).not.toContain("Connection or approval authority changed");
      }
      if (verdict === "write" || verdict === "destructive") {
        expect(html).toContain(`Approve ${verdict}`);
        expect(reviewCard(card, { mode, verdict }, true)).not.toContain("sql-frame");
      }
    }
  }
});
it("counts failures and keeps a periodic check distinct from a reconnect", () => {
  const current: ConnectionMode = {
    mode: "read",
    profileId: "p",
    destinationRevision: "d",
    generation: "g",
    offer: 0,
    age: 4,
  };
  expect(connectionMark(current, false)).toBe("off");
  expect(connectionMark({ ...current, age: undefined }, true)).toBe("off");
  expect(connectionMark({ ...current, checking: true, opening: "attempt" }, false)).toBe("start");
  expect(connectionMark({ ...current, age: undefined, rejected: true }, true)).toBe("lost");
  expect(nextCheck(4)).toBe("Checking again in 11s.");
  expect(nextCheck(15)).toBe("Checking again shortly.");
  expect(nextCheck(16)).toBe("Checking again shortly.");
  expect(
    [0, 1, 2, 3].map((failures) => connectionMark({ ...current, failures, checking: true }, true)),
  ).toEqual(["ok", "one", "two", "three"]);
  for (const retry of [3, 2, 1]) expect(connectionMark({ ...current, retry }, false)).toBe("lost");
  expect(connectionMark({ ...current, retry: 0, checking: true }, false)).toBe("start");
});
it("preserves affected and returned counts independently in exports", () => {
  const data = { fields: [], rows: [], truncated: false, rowCount: null, affectedRows: 0 };
  expect(positional(data)).toMatchObject(data);
  expect(JSON.parse(formatted("json", data))).toEqual(data);
});
it("keeps numeric CSV precision and guards text and malformed numbers by position", () => {
  const data = {
    fields: [21, 23, 20, 1700, 700, 701, 25, 23].map((typeOid) => ({ name: "-n", typeOid })),
    rows: [["-5", "-5", "-9007199254740993", "-5.000", "-5e-8", "-0", "-5", "-1+2"]],
    truncated: false,
    rowCount: 1,
  };
  expect(formatted("csv", data).split("\r\n")).toEqual([
    `\ufeff${Array(8).fill("'-n").join(",")}`,
    "-5,-5,-9007199254740993,-5.000,-5e-8,-0,'-5,'-1+2",
    "",
  ]);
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
