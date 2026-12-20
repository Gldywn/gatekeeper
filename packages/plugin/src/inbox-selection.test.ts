import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Card } from "../../ui/src/types";

vi.mock("@beekeeperstudio/plugin", () => ({
  appStorage: { getItem: vi.fn(), setItem: vi.fn() },
  log: { error: vi.fn() },
  addNotificationListener: vi.fn(),
  broadcast: {},
  clipboard: {},
  getColumns: vi.fn(),
  getConnectionInfo: vi.fn(),
  openExternal: vi.fn(),
  runQuery: vi.fn(),
  setTabTitle: vi.fn(),
}));
vi.mock("./anim", () => ({ enter: vi.fn(), reveal: vi.fn(), pulse: vi.fn() }));

import { Gatekeeper } from "./app";

const card = (id: string): Card => ({
  id,
  sql: "SELECT 1",
  state: "ready",
  leaseId: "lease",
  leaseExpiresAt: Date.now() + 60_000,
  expiresAt: Date.now() + 60_000,
  createdAt: Date.now(),
  sessionId: "s1",
  session: null,
});

// The real selection paths on an app whose DOM and renderers are stubbed: what is checked is
// which selection each tab keeps and when the right pane is redrawn.
function harness() {
  const app = Object.create(Gatekeeper.prototype);
  Object.assign(app, {
    cards: [card("a"), card("b")],
    recent: [],
    decided: [],
    unrecorded: new WeakSet(),
    refreshRecent: vi.fn(),
    denyDrafts: new Map(),
    connGeneration: 0,
    connectionName: "test",
    tab: "queue",
    selection: { queue: null, audit: null },
    databaseType: "postgresql",
    autoEnabled: false,
    autoDeferred: new Set(),
    root: { querySelector: () => null, querySelectorAll: () => [] },
    settingsStore: { get: () => ({ recentlyResolved: 20 }) },
    confirmModal: { dismissFor: vi.fn() },
    detailView: { setPendingCount: vi.fn(), shrink: vi.fn(() => false), close: vi.fn() },
    renderQueueList: vi.fn(),
    renderSelection: vi.fn(),
    updateTabTitle: vi.fn(),
    autoHold: vi.fn(),
  });
  return app;
}

beforeEach(() => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
});

describe("Inbox selection", () => {
  it("never picks a row on its own when proposals arrive", () => {
    const app = harness();
    app.renderQueue("b");
    expect(app.selection.queue).toBeNull();
    expect(app.renderSelection).toHaveBeenCalledOnce();
  });

  it("gives the enlarged rows the tab's own count of what waits, executing cards apart", () => {
    const app = harness();
    app.cards[1].state = "executing";
    app.renderQueue();
    expect(app.detailView.setPendingCount).toHaveBeenLastCalledWith(1);
    app.cards = [];
    app.renderQueue();
    expect(app.detailView.setPendingCount).toHaveBeenLastCalledWith(0);
  });

  it("goes from the enlarged rows to the Queue's list and tab, keeping its selection", () => {
    const app = harness();
    app.tab = "audit";
    app.selection = { queue: { kind: "hist", id: "h" }, audit: { kind: "audit", id: "x" } };
    const inbox = { setAttribute: vi.fn() };
    const tab = { focus: vi.fn() };
    app.root = {
      querySelector: (s: string) => (s === "#inbox" ? inbox : s === "#tabQueue" ? tab : null),
    };
    app.applyTab = vi.fn();
    app.exportDialog = { close: vi.fn() };
    app.activityView = { close: vi.fn() };
    app.openQueue();
    expect(app.detailView.shrink).toHaveBeenCalledWith(false);
    expect(app.tab).toBe("queue");
    expect(app.selection.queue).toEqual({ kind: "hist", id: "h" });
    expect(inbox.setAttribute).toHaveBeenCalledWith("data-show", "list");
    expect(tab.focus).toHaveBeenCalledOnce();
  });

  it("rebuilds the open card for its own changes only", () => {
    const app = harness();
    app.selection.queue = { kind: "card", id: "a" };
    app.renderQueue("b");
    expect(app.renderSelection).not.toHaveBeenCalled();
    app.renderQueue("a");
    expect(app.renderSelection).toHaveBeenCalledOnce();
  });

  it("keeps a decided card open as its outcome, its rows held by the open pane only", () => {
    const app = harness();
    app.selection.queue = { kind: "card", id: "a" };
    const result = { fields: [{ name: "a" }], rows: [{ a: 1 }], rowCount: 1, truncated: false };
    app.finish("a", "approved", "1 row returned", { result, recorded: true, kept: true });
    expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a", item: { result } });
    expect(app.decided[0]).toMatchObject({ id: "a", status: "approved", kept: true });
    expect(app.decided[0].result).toEqual({ ...result, fields: [], rows: [] });
    expect(app.renderSelection).toHaveBeenCalledWith(true);
    expect(app.refreshRecent).toHaveBeenCalledOnce();
  });

  // Without its rows the listed copy cannot tell how many were sent: the kept copy says it.
  it("lists a result the host cut without claiming the cut", () => {
    const app = harness();
    app.selection.queue = { kind: "card", id: "a" };
    const result = { fields: [{ name: "a" }], rows: [{ a: 1 }], rowCount: null, truncated: true };
    app.finish("a", "approved", "", { result, recorded: true, kept: true });
    expect(app.selection.queue).toMatchObject({ item: { result } });
    expect(app.decided[0].result).toEqual({
      fields: [],
      rows: [],
      rowCount: null,
      truncated: false,
    });
  });

  it("leaves the Audit Trail's open entry alone when the queue's card is decided", () => {
    const app = harness();
    app.tab = "audit";
    app.selection = { queue: { kind: "card", id: "a" }, audit: { kind: "audit", id: "x" } };
    app.finish("a", "rejected", "declined");
    expect(app.selection.queue).toMatchObject({
      kind: "hist",
      id: "a",
      item: { status: "rejected" },
    });
    expect(app.selection.audit).toEqual({ kind: "audit", id: "x" });
    expect(app.renderSelection).not.toHaveBeenCalled();
  });

  it("lists only the endings the server acknowledged, the gate's refusal included", () => {
    const app = harness();
    app.selection.queue = { kind: "card", id: "a" };
    app.finish("a", "rejected", "declined", { declinedBy: "human", recorded: false });
    app.finish("b", "failed", "lease lost");
    // Both stay in the open pane only: the server acknowledged neither.
    expect(app.decided).toEqual([]);
    expect(app.selection.queue).toMatchObject({
      kind: "hist",
      item: { status: "rejected", declinedBy: "human" },
    });
    expect(app.unrecorded.has(app.selection.queue.item)).toBe(true);
    const gate = harness();
    gate.finish("a", "rejected", "blocked", {
      reason: "Write mode is required.",
      declinedBy: "gate",
      recorded: true,
    });
    expect(gate.decided[0]).toMatchObject({
      status: "rejected",
      reason: "Write mode is required.",
      declinedBy: "gate",
    });
  });

  it("holds no rows in the provisional list and no more entries than Recently resolved shows", () => {
    const app = harness();
    const result = { fields: [{ name: "a" }], rows: [{ a: 1 }], rowCount: 1, truncated: false };
    // Deliveries keep succeeding while no server page arrives to reconcile them.
    for (let i = 0; i < 30; i++) {
      app.cards.push(card(`c${i}`));
      app.finish(`c${i}`, "approved", "1 row returned", { result, recorded: true, kept: true });
    }
    expect(app.decided).toHaveLength(20);
    expect(app.decided.every((i: { result: { rows: unknown[] } }) => !i.result.rows.length)).toBe(
      true,
    );
  });

  it("drops another card without touching the open one", () => {
    const app = harness();
    app.selection.queue = { kind: "card", id: "a" };
    app.finish("b", "expired", "expired");
    expect(app.selection.queue).toEqual({ kind: "card", id: "a" });
    expect(app.renderSelection).not.toHaveBeenCalled();
  });
});

describe("Recently resolved from the server", () => {
  const entry = (id: string, decidedAt: number, patch: Record<string, unknown> = {}) => ({
    id,
    createdAt: decidedAt - 1_000,
    decidedAt,
    sessionId: "s1",
    harness: null,
    project: null,
    sessionLabel: null,
    sql: "SELECT 1",
    intent: null,
    state: "approved",
    reason: null,
    error: null,
    rowCount: 1,
    affectedRows: null,
    ...patch,
  });

  function served(pages: unknown[][]) {
    const app = harness();
    delete app.refreshRecent;
    let resolveNext: (() => void) | undefined;
    const activity = vi.fn(
      (_scope: unknown, _before: unknown, _limit: number) =>
        new Promise((resolve) => {
          const page = { activity: pages.shift() ?? [], more: false };
          resolveNext = () => resolve(page);
        }),
    );
    Object.assign(app, {
      polling: true,
      databaseType: "postgresql",
      conn: null,
      broker: { activity },
      recentLoading: false,
      recentAgain: false,
      recentAt: 0,
    });
    const answer = async () => {
      resolveNext?.();
      await new Promise((r) => setTimeout(r, 0));
    };
    return { app, activity, answer };
  }

  it("lists the server's newest decisions at its count, this tab's own until the page has them", async () => {
    const now = Date.now();
    const { app, activity, answer } = served([[entry("srv", now - 5_000)]]);
    const mine = { id: "mine", status: "approved", note: "", sql: "SELECT 1", resolvedAt: now };
    app.decided = [mine];
    const refresh = app.refreshRecent();
    await answer();
    await refresh;
    expect(activity.mock.calls[0][2]).toBe(20);
    expect(app.recentItems().map((i: { id: string }) => i.id)).toEqual(["mine", "srv"]);
    expect(app.renderQueueList).toHaveBeenCalled();
    // Once the server lists it, the server's record is what shows.
    const { app: next, answer: again } = served([[entry("mine", now), entry("srv", now - 5_000)]]);
    next.decided = [mine];
    const second = next.refreshRecent();
    await again();
    await second;
    expect(next.decided).toEqual([]);
    expect(next.recentItems()[0]).toMatchObject({ id: "mine", note: "1 row returned" });
  });

  it("drops a page that lands after a connection switch", async () => {
    const { app, answer } = served([[entry("old", Date.now())]]);
    const refresh = app.refreshRecent();
    app.connGeneration++;
    await answer();
    await refresh;
    expect(app.recent).toEqual([]);
    expect(app.renderQueueList).not.toHaveBeenCalled();
  });

  it("folds overlapping refreshes into one more read", async () => {
    const { app, activity, answer } = served([[], [], []]);
    const first = app.refreshRecent();
    void app.refreshRecent();
    void app.refreshRecent();
    expect(activity).toHaveBeenCalledOnce();
    await answer();
    await first;
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it("replaces an unconfirmed open outcome once the server records how it ended", async () => {
    // The result did land: only its acknowledgement was lost.
    const { app, answer } = served([[entry("a", Date.now())]]);
    const local = {
      id: "a",
      status: "failed",
      note: "result not delivered",
      outcome: "result not delivered",
    };
    app.unrecorded.add(local);
    app.selection.queue = { kind: "hist", id: "a", item: local };
    const refresh = app.refreshRecent();
    await answer();
    await refresh;
    expect(app.selection.queue.item).toMatchObject({ status: "approved" });
    expect(app.renderSelection).toHaveBeenCalledWith(true);
  });

  it("keeps what this tab saw when the server can only say the outcome is unknown", async () => {
    const { app, answer } = served([
      [entry("a", Date.now(), { state: "failed", error: "execution_unknown" })],
    ]);
    app.cards = [card("a")];
    app.selection.queue = { kind: "card", id: "a" };
    app.finish("a", "failed", "result not delivered");
    const local = app.selection.queue.item;
    expect(app.recentItems()[0]).toMatchObject({ id: "a", outcome: "result not delivered" });
    // finish() asked the server for its page; it answers with its own record of the request.
    await answer();
    expect(app.recent).toHaveLength(1);
    // The database returned successfully: that stays the fact, in the list and the open pane.
    expect(app.recentItems()).toHaveLength(1);
    expect(app.recentItems()[0]).toMatchObject({ id: "a", outcome: "result not delivered" });
    expect(app.selection.queue.item).toBe(local);
  });

  it("cuts an older broker's full page to the count, and draws an unchanged page once", async () => {
    const now = Date.now();
    const page = Array.from({ length: 30 }, (_, i) => entry(`srv${i}`, now - i * 1_000));
    const { app, answer } = served([page, page]);
    const first = app.refreshRecent();
    await answer();
    await first;
    expect(app.recent).toHaveLength(20);
    const second = app.refreshRecent();
    await answer();
    await second;
    expect(app.renderQueueList).toHaveBeenCalledOnce();
  });

  it("leaves an acknowledged open outcome, rows and all, when the server lists it", async () => {
    const { app, answer } = served([[entry("a", Date.now())]]);
    const result = { fields: [{ name: "a" }], rows: [{ a: 1 }], rowCount: 1, truncated: false };
    const mine = { id: "a", status: "approved", note: "1 row returned", result };
    app.selection.queue = { kind: "hist", id: "a", item: mine };
    const refresh = app.refreshRecent();
    await answer();
    await refresh;
    expect(app.selection.queue.item).toBe(mine);
    expect(app.renderSelection).not.toHaveBeenCalled();
  });

  it("lets a provisional decision go once a full page reaches past it", async () => {
    const now = Date.now();
    const page = Array.from({ length: 20 }, (_, i) => entry(`srv${i}`, now - i * 1_000));
    const { app, answer } = served([page]);
    app.decided = [
      { id: "old", status: "approved", note: "", sql: "SELECT 1", resolvedAt: now - 60_000 },
    ];
    const refresh = app.refreshRecent();
    await answer();
    await refresh;
    expect(app.decided).toEqual([]);
  });
});

describe("after a human decision", () => {
  // The server acknowledged each decision unless a test says otherwise.
  const ack = { recorded: true };
  function queue(...ids: string[]) {
    const app = harness();
    app.cards = ids.map(card);
    return app;
  }
  const decide = (app: ReturnType<typeof harness>, id: string, source = "human") => {
    app.selection.queue = { kind: "card", id };
    app.cards.find((c: Card) => c.id === id).approval = { source };
  };

  async function approveFirst(...ids: string[]) {
    const app = queue("a", ...ids);
    const back = narrow(app, "detail", undefined);
    const detail = app.root.querySelector("#inbox").querySelector("#detailBody");
    detail.scrollTop = 500;
    app.selection.queue = { kind: "card", id: "a" };
    app.cards[0].endSeen = true;
    app.mode = "read";
    app.checkConnection = vi.fn().mockResolvedValue(true);
    app.postExecuting = vi.fn().mockResolvedValue("attempt");
    app.postResult = vi.fn().mockResolvedValue(true);
    app.archive = { seal: vi.fn().mockResolvedValue("sealed") };
    const result = Promise.withResolvers<{ rows: never[]; fields: never[] }>();
    app.execution = { run: vi.fn(() => result.promise) };
    const approval = app.approve("a");
    await vi.waitFor(() => expect(app.execution.run).toHaveBeenCalledOnce());
    return { app, result, approval, back, detail };
  }

  it("keeps the only approval open through execution and shows its result", async () => {
    const { app, result, approval } = await approveFirst();
    expect(app.selection.queue).toEqual({ kind: "card", id: "a" });
    result.resolve({ rows: [], fields: [] });
    await approval;
    expect(app.selection.queue).toMatchObject({
      kind: "hist",
      id: "a",
      item: { status: "approved" },
    });
  });

  it("opens the next request during execution without carrying over the SQL review", async () => {
    const { app, result, approval, back, detail } = await approveFirst("b", "c");
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
    expect(detail.scrollTop).toBe(0);
    expect(back.focus).toHaveBeenCalledOnce();
    await app.approve("b");
    expect(app.cards[1].state).toBe("ready");
    expect(app.execution.run).toHaveBeenCalledOnce();

    back.focus.mockClear();
    vi.stubGlobal("document", { activeElement: { dataset: { denyInput: "b" } }, body: {} });
    detail.scrollTop = 320;
    app.denyDrafts.set("b", "Still typing");
    app.renderSelection.mockClear();
    result.resolve({ rows: [], fields: [] });
    await approval;
    expect(app.decided[0]).toMatchObject({ id: "a", status: "approved" });
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
    expect(app.renderSelection).not.toHaveBeenCalled();
    expect(back.focus).not.toHaveBeenCalled();
    expect(detail.scrollTop).toBe(320);
    expect(app.denyDrafts.get("b")).toBe("Still typing");
  });

  it("returns to the waiting request when a reopened run succeeds", async () => {
    const { app, result, approval } = await approveFirst("b");
    app.select({ kind: "card", id: "a" });
    result.resolve({ rows: [], fields: [] });
    await approval;
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
  });

  it("does not apply the second click of a double-click to the next request", async () => {
    const { app, result, approval } = await approveFirst("b");
    const next = app.cards[1];
    next.endSeen = true;
    const button = { getAttribute: () => next.id };
    const target = { closest: (s: string) => (s === "[data-approve]" ? button : null) };
    app.approve = vi.fn();
    app.onInboxClick({ target, detail: 2 });
    expect(app.approve).not.toHaveBeenCalled();
    app.onInboxClick({ target, detail: 1 });
    app.onInboxClick({ target, detail: 0 });
    expect(app.approve.mock.calls).toEqual([["b"], ["b"]]);
    result.resolve({ rows: [], fields: [] });
    await approval;
  });

  it("opens the next request waiting below, as a click on it would", () => {
    const app = queue("a", "b", "c");
    decide(app, "b");
    app.finish("b", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "c" });
    expect(app.decided[0]).toMatchObject({ id: "b", status: "approved" });
    expect(app.renderSelection).toHaveBeenCalledWith(true);
  });

  it("passes over a request whose proposal or lease has run out", () => {
    const app = queue("a", "b", "c", "d");
    app.cards[1].expiresAt = Date.now() - 1;
    app.cards[2].leaseExpiresAt = Date.now() - 1;
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "d" });
  });

  it("goes back to the top from the last row", () => {
    const app = queue("a", "b", "c");
    decide(app, "c");
    app.finish("c", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "a" });
  });

  it("moves on after a decline too", async () => {
    const app = queue("a", "b");
    app.selection.queue = { kind: "card", id: "a" };
    app.postResult = vi.fn().mockResolvedValue(true);
    await app.reject("a");
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
  });

  it("advances from the last row only after sending Request changes", async () => {
    const app = queue("a", "b");
    app.selection.queue = { kind: "card", id: "b" };
    app.root.querySelector = (s: string) =>
      s.endsWith(".deny-reason") ? { value: "Limit rows" } : null;
    app.postResult = vi.fn().mockResolvedValue(true);
    app.denyDrafts.set("b", "Limit rows");
    app.confirmDeny("b");
    expect(app.selection.queue.id).toBe("b");
    await vi.waitFor(() => expect(app.selection.queue.id).toBe("a"));
    expect(app.decided[0]).toMatchObject({ status: "rejected", reason: "Limit rows" });
  });

  it("stays on a decline the server never acknowledged, the only place it shows", () => {
    const app = queue("a", "b");
    app.selection.queue = { kind: "card", id: "a" };
    app.finish("a", "rejected", "declined", { recorded: false });
    expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a" });
  });

  it("keeps the outcome open when nothing else waits for a human", () => {
    const app = queue("a", "b");
    app.cards[1].state = "executing";
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a" });
  });

  it("stays on the outcome of an Auto mode approval, a failure or an expiry", () => {
    for (const [status, source] of [
      ["approved", "automatic"],
      ["failed", "human"],
      ["expired", "human"],
    ] as const) {
      const app = queue("a", "b");
      decide(app, "a", source);
      app.finish("a", status, status, ack);
      expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a" });
    }
  });

  it("stays on the outcome of a rejection the load check made on its own", () => {
    const app = queue("a", "b");
    app.selection.queue = { kind: "card", id: "a" };
    app.finish("a", "rejected", "heavy query, auto-denied", { ...ack, autoDenied: true });
    expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a" });
  });

  it("skips what Auto mode is evaluating or will evaluate, and stops on what it held", () => {
    const app = queue("a", "b", "c", "d");
    Object.assign(app, { autoEnabled: true, autoGeneration: 1, autoCard: app.cards[1] });
    app.cards[1].autoAttempt = 1;
    app.cards[3].autoAttempt = 1;
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "d" });
  });

  it("stops on a card whose evaluation timed out, before its calls settle", () => {
    const app = queue("a", "b");
    const abort = new AbortController();
    Object.assign(app, { autoEnabled: true, autoGeneration: 1, autoCard: app.cards[1] });
    app.autoAbort = abort;
    app.cards[1].autoAttempt = 1;
    abort.abort();
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
  });

  it("includes a write and a request already waiting when Auto mode was switched on", () => {
    const app = queue("a", "b", "c");
    Object.assign(app, { autoEnabled: true, autoGeneration: 1, autoDeferred: new Set(["c"]) });
    app.cards[1].sql = "DELETE FROM t";
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
    decide(app, "b");
    app.finish("b", "rejected", "declined", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "c" });
  });

  // A narrow tab: the decided card's detail (or the list it went back to), Back, a hidden list.
  function narrow(app: ReturnType<typeof harness>, show: "detail" | "list", focused: unknown) {
    const back = { focus: vi.fn() };
    const detailBody = { contains: (el: unknown) => el === back };
    const inbox = {
      getAttribute: () => show,
      setAttribute: vi.fn(),
      querySelector: (s: string) => (s === "#detailBody" ? detailBody : null),
    };
    const nodes: Record<string, unknown> = {
      "#inbox": inbox,
      '[data-row="a"]': { classList: { add: vi.fn() } },
      ".pane-list": { offsetParent: null },
      "[data-back]": back,
    };
    app.root = { querySelector: (s: string) => nodes[s] ?? null, querySelectorAll: () => [] };
    vi.stubGlobal("document", { activeElement: focused ?? back, body: {} });
    return back;
  }

  it("keeps the focus on an overlay or another row, and still opens the next request", () => {
    const app = queue("a", "b");
    const back = narrow(app, "detail", { dataset: {} });
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toEqual({ kind: "card", id: "b" });
    expect(back.focus).not.toHaveBeenCalled();
  });

  it("takes the focus to Back when it was on the decided request", () => {
    const app = queue("a", "b");
    const back = narrow(app, "detail", undefined);
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(back.focus).toHaveBeenCalled();
  });

  it("stays on the outcome when the human went back to a narrow list meanwhile", () => {
    const app = queue("a", "b");
    const back = narrow(app, "list", { dataset: {} });
    decide(app, "a");
    app.finish("a", "approved", "1 row returned", ack);
    expect(app.selection.queue).toMatchObject({ kind: "hist", id: "a" });
    expect(back.focus).not.toHaveBeenCalled();
  });

  it("leaves a selection the human changed meanwhile, or another tab, alone", () => {
    const moved = queue("a", "b", "c");
    decide(moved, "a");
    moved.selection.queue = { kind: "card", id: "c" };
    moved.finish("a", "approved", "1 row returned", ack);
    expect(moved.selection.queue).toEqual({ kind: "card", id: "c" });
    const audit = queue("a", "b");
    decide(audit, "a");
    audit.tab = "audit";
    audit.finish("a", "approved", "1 row returned", ack);
    expect(audit.selection.queue).toMatchObject({ kind: "hist", id: "a" });
  });
});

describe("overlay thumbs", () => {
  it("lets them go when the Inbox leaves for standby or the no-server screen", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }), setTimeout: vi.fn() });
    for (const leave of ["renderStandby", "renderNoBroker"] as const) {
      const app = harness();
      const dispose = [vi.fn(), vi.fn()];
      app.overlayScrolls = [...dispose];
      app.stopProbe = vi.fn();
      app.root = { innerHTML: "", querySelector: () => null };
      // An open confirm, Settings, notice or export must not keep its hold on the shell being replaced.
      app.confirmModal = { cancel: vi.fn() };
      app.settingsView = { close: vi.fn() };
      const noticeRelease = vi.fn();
      app.noticeRelease = noticeRelease;
      app.exportDialog = { close: vi.fn() };
      app.detailView = { close: vi.fn() };
      app[leave]();
      for (const d of dispose) expect(d).toHaveBeenCalledOnce();
      expect(app.overlayScrolls).toEqual([]);
      expect(app.confirmModal.cancel).toHaveBeenCalledOnce();
      expect(app.settingsView.close).toHaveBeenCalledOnce();
      expect(noticeRelease).toHaveBeenCalledOnce();
      expect(app.noticeRelease).toBeUndefined();
      expect(app.exportDialog.close).toHaveBeenCalledOnce();
      // The detail's grid too, enlarged or not.
      expect(app.detailView.close).toHaveBeenCalledOnce();
    }
  });
});

describe("the database notice", () => {
  it("opens as a modal dialog on Continue, and lets the page go when it closes", async () => {
    const app = harness();
    app.conn = { databaseType: "sqlite" };
    const focused: string[] = [];
    const background = { inert: false, hidden: false };
    const overlay = {
      hidden: true,
      innerHTML: "",
      parentElement: { children: [] as object[] },
      querySelector: (s: string) => ({ focus: () => focused.push(s) }),
    };
    overlay.parentElement.children.push(background, overlay);
    app.root = { querySelector: (s: string) => (s === "#notice" ? overlay : null) };
    // Rows enlarged meanwhile go back first, the focus left to the notice.
    app.detailView.shrink = vi.fn(() => {
      expect(background.inert).toBe(false);
      return true;
    });
    await app.maybeShowDbNotice();
    expect(app.detailView.shrink).toHaveBeenCalledWith(false);
    expect(overlay.hidden).toBe(false);
    expect(overlay.innerHTML).toContain(
      'role="dialog" aria-modal="true" aria-labelledby="dbnTitle"',
    );
    expect(overlay.innerHTML).toContain('<button class="dbn-link" type="button" data-notice-hush>');
    expect(focused).toEqual(["[data-notice-continue]"]);
    expect(background.inert).toBe(true);
    app.hideDbNotice();
    expect(overlay.hidden).toBe(true);
    expect(background.inert).toBe(false);
    expect(app.noticeRelease).toBeUndefined();
  });
});

describe("closing the open item", () => {
  it("clears this tab's selection only, and gives the focus back to its row or the tab", () => {
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const app = harness();
    const row = { offsetParent: {} as unknown, focus: vi.fn(), setAttribute: vi.fn() };
    const tab = { focus: vi.fn() };
    let held: typeof row | null = row;
    const inbox = { setAttribute: vi.fn() };
    app.root = {
      querySelector: (s: string) =>
        s === "#inbox"
          ? inbox
          : s === '#listQueue [data-row="a"]'
            ? held
            : s === '[data-tab][aria-selected="true"]'
              ? tab
              : null,
      querySelectorAll: () => (held ? [held] : []),
    };
    app.selection = { queue: { kind: "card", id: "a" }, audit: { kind: "audit", id: "x" } };
    app.closeSelection();
    expect(app.selection).toEqual({ queue: null, audit: { kind: "audit", id: "x" } });
    expect(row.setAttribute).toHaveBeenCalledWith("aria-current", "false");
    expect(app.renderSelection).toHaveBeenCalledWith(true);
    // A later narrow layout opens on the list.
    expect(inbox.setAttribute).toHaveBeenCalledWith("data-show", "list");
    expect(row.focus).toHaveBeenCalledOnce();
    // Its row gone from the list: the open tab takes the focus.
    held = null;
    app.selection.queue = { kind: "hist", id: "a" };
    app.closeSelection();
    expect(tab.focus).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("takes an Escape from the Inbox, never one from a field inside it", () => {
    const app = harness();
    const from = (inside: boolean, field: boolean) => ({
      target: {
        closest: (s: string) => (s === "#inbox" ? inside : field ? {} : null),
      },
    });
    expect(app.inInbox(from(true, false))).toBe(true);
    expect(app.inInbox(from(true, true))).toBe(false);
    expect(app.inInbox(from(false, false))).toBe(false);
    // The focus on the body: the clicked control is gone, the Escape is still the Inbox's.
    const body = { closest: () => null } as { closest: () => null; ownerDocument?: unknown };
    body.ownerDocument = { body };
    expect(app.inInbox({ target: body })).toBe(true);
  });

  it("hands the focus to the open row when a rebuild took the focused control", () => {
    const app = harness();
    delete app.renderSelection;
    const button = {};
    const doc = { activeElement: button as unknown };
    vi.stubGlobal("document", doc);
    app.root = {
      querySelector: (s: string) =>
        s === "#detailBody" ? { contains: (el: unknown) => el === button } : null,
    };
    app.focusSelectedRow = vi.fn();
    app.paintSelection = vi.fn(() => {
      doc.activeElement = {};
    });
    app.renderSelection(true);
    expect(app.paintSelection).toHaveBeenCalledWith(true);
    expect(app.focusSelectedRow).toHaveBeenCalledOnce();
    // A rebuild that keeps the focus in the pane (an open reason field) leaves it there.
    doc.activeElement = button;
    app.paintSelection = vi.fn();
    app.renderSelection();
    // Nor does one while the focus is elsewhere.
    doc.activeElement = {};
    app.renderSelection();
    expect(app.focusSelectedRow).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("keeps the focus in the enlarged rows, and finds the row when they go", () => {
    const app = harness();
    delete app.renderSelection;
    const holder = {};
    const doc = { activeElement: holder as unknown };
    vi.stubGlobal("document", doc);
    let enlarged = true;
    app.root = {
      querySelector: (s: string) =>
        s === "#results:not([hidden])" && enlarged
          ? { contains: (el: unknown) => el === holder }
          : null,
    };
    app.focusSelectedRow = vi.fn();
    app.paintSelection = vi.fn();
    app.renderSelection();
    expect(app.focusSelectedRow).not.toHaveBeenCalled();
    // Shed rows or another selection close the dialog under the focus.
    app.paintSelection = vi.fn(() => {
      enlarged = false;
      doc.activeElement = {};
    });
    app.renderSelection(true);
    expect(app.focusSelectedRow).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});

describe("the Audit Trail's first view", () => {
  const entry = {
    id: "e1",
    createdAt: 1,
    decidedAt: 2,
    sessionId: "s1",
    harness: null,
    project: null,
    sessionLabel: null,
    sql: "SELECT 1",
    intent: null,
    state: "approved",
    reason: null,
    error: null,
    rowCount: 1,
    affectedRows: null,
  };

  it("opens on the first decision it lists, and keeps one already open", () => {
    const app = harness();
    const row = { dataset: { row: "e1" }, setAttribute: vi.fn() };
    app.tab = "audit";
    app.root = { querySelector: () => row };
    app.activityView = {
      entry: (id: string) => (id === "e1" ? entry : undefined),
      newest: () => entry,
    };
    app.openNewestAudit();
    expect(app.selection.audit).toMatchObject({ kind: "audit", id: "e1" });
    expect(row.setAttribute).toHaveBeenCalledWith("aria-current", "true");
    expect(app.renderSelection).toHaveBeenCalledWith(true);
    app.selection.audit = { kind: "audit", id: "older" };
    app.openNewestAudit();
    expect(app.selection.audit.id).toBe("older");
  });

  it("shows its empty state when it holds nothing, and has no close of its own", () => {
    const app = harness();
    app.tab = "audit";
    app.root = { querySelector: () => null };
    app.activityView = { entry: () => undefined, newest: () => undefined };
    app.openNewestAudit();
    expect(app.selection.audit).toBeNull();
    expect(app.renderSelection).toHaveBeenCalledWith(true);
    app.selection.audit = { kind: "audit", id: "e1" };
    app.closeSelection();
    expect(app.selection.audit).toEqual({ kind: "audit", id: "e1" });
  });
});
