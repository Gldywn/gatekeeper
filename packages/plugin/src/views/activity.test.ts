// Days are grouped on local dates; pin the zone so the fixtures land on the same day anywhere.
process.env.TZ = "UTC";

import type { ActivityPage } from "@gatekeeper/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEntry } from "../../../ui/src/types";
import type { BrokerClient } from "../net/broker";

vi.mock("@beekeeperstudio/plugin", () => ({ log: { error: vi.fn() }, requestFileSave: vi.fn() }));

import { ActivityView, splitWholeDays } from "./activity";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 9, 12);
let seq = 0;

// Created newest first: each call is older than the previous one on the same day.
function entry(daysAgo: number): ActivityEntry {
  seq++;
  const decidedAt = T0 - daysAgo * DAY - seq * 1000;
  return {
    id: `req_${seq.toString(16).padStart(12, "0")}`,
    createdAt: decidedAt - 500,
    decidedAt,
    sessionId: "s1",
    harness: null,
    project: null,
    sessionLabel: null,
    sql: "SELECT 1",
    intent: "check",
    state: "approved",
    reason: null,
    error: null,
    rowCount: 1,
    affectedRows: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeObserver {
  static current: FakeObserver | null = null;
  disconnected = false;
  constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {
    FakeObserver.current = this;
  }
  observe(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
}

function element() {
  return {
    innerHTML: "",
    hidden: true,
    insertAdjacentHTML(_where: string, html: string) {
      this.innerHTML += html;
    },
    querySelector: (_sel: string): unknown => null,
  };
}

const frames = new Map<number, () => void>();
let frameId = 0;
let tailTop = 500;

function harness() {
  const panel = { ...element(), getBoundingClientRect: () => ({ top: 0, bottom: 800 }) };
  const body = element();
  const tail = {
    ...element(),
    getBoundingClientRect: () => ({ top: tailTop, bottom: tailTop }),
  };
  const nodes: Record<string, unknown> = {
    "#listAudit": panel,
    "#listAudit .act-body": body,
    "#listAudit .act-tail": tail,
  };
  const activity = vi.fn<(scope?: string, before?: unknown) => Promise<ActivityPage | null>>();
  const view = new ActivityView({
    root: { querySelector: (sel: string) => nodes[sel] ?? null } as unknown as HTMLElement,
    broker: { activity } as unknown as BrokerClient,
    connectionName: () => "conn",
    scope: () => "scope",
    selected: () => null,
    databaseType: () => "postgresql",
  });
  const days = () => [...body.innerHTML.matchAll(/data-day="([^"]+)"/g)].map((m) => m[1]);
  return { view, activity, body, tail, days };
}

const runFrames = () => {
  const pending = [...frames.values()];
  frames.clear();
  for (const frame of pending) {
    frame();
  }
};

beforeEach(() => {
  // Which days count as this month depends on the clock: pin it to the fixtures' date.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  seq = 0;
  frames.clear();
  tailTop = 500;
  FakeObserver.current = null;
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.set(++frameId, cb);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("splitWholeDays", () => {
  it("holds back the oldest day while older entries exist", () => {
    const [a, b, c] = [entry(0), entry(0), entry(1)];
    expect(splitWholeDays([a, b, c], true)).toEqual([[a, b], [c]]);
    expect(splitWholeDays([a, b, c], false)).toEqual([[a, b, c], []]);
    expect(splitWholeDays([a, b], true)).toEqual([[], [a, b]]);
  });
});

describe("ActivityView paging", () => {
  it("fetches past a day spanning several pages and shows that day once, whole", async () => {
    const { view, activity, days } = harness();
    const p1 = [entry(0), entry(0)];
    const p2 = [entry(0), entry(0)];
    const p3 = [entry(0), entry(1)];
    activity
      .mockResolvedValueOnce({ activity: p1, more: true })
      .mockResolvedValueOnce({ activity: p2, more: true })
      .mockResolvedValueOnce({ activity: p3, more: true });
    await view.open();
    expect(activity).toHaveBeenCalledTimes(3);
    expect(activity.mock.calls[1][1]).toBe(p1[1]);
    expect(activity.mock.calls[2][1]).toBe(p2[1]);
    expect(days()).toEqual(["2026-10-09"]);
    expect(FakeObserver.current?.disconnected).toBe(false);
  });

  it("keeps a failed page's progress, ends on a retry row, and resumes from it", async () => {
    const { view, activity, body, tail, days } = harness();
    const held = entry(1);
    activity.mockResolvedValueOnce({ activity: [entry(0), held], more: true });
    await view.open();
    const shown = body.innerHTML;

    activity.mockRejectedValueOnce(new TypeError("fetch failed"));
    await view.loadOlder();
    expect(tail.innerHTML).toContain("The broker did not answer.");
    expect(tail.innerHTML).toContain("data-act-retry");
    expect(body.innerHTML).toBe(shown);
    // A failure schedules nothing: only Retry or a fresh scroll into view tries again.
    expect(frames.size).toBe(0);

    activity.mockResolvedValueOnce({ activity: [entry(2)], more: false });
    await view.loadOlder();
    expect(activity.mock.calls[2][1]).toBe(held);
    expect(days()).toEqual(["2026-10-09", "2026-10-08", "2026-10-07"]);
    expect(tail.innerHTML).toBe("");
    expect(FakeObserver.current?.disconnected).toBe(true);
  });

  it("treats an empty page as the end, even one claiming more", async () => {
    const { view, activity, days } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true })
      .mockResolvedValueOnce({ activity: [], more: true });
    await view.open();
    await view.loadOlder();
    expect(activity).toHaveBeenCalledTimes(2);
    expect(days()).toEqual(["2026-10-09", "2026-10-08"]);
    expect(FakeObserver.current?.disconnected).toBe(true);
  });

  it("loads once when the list end and Retry fire together", async () => {
    const { view, activity } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true });
    await view.open();
    const page = deferred<ActivityPage>();
    activity.mockReturnValueOnce(page.promise);
    FakeObserver.current?.callback([{ isIntersecting: true }]);
    void view.loadOlder();
    expect(activity).toHaveBeenCalledTimes(2);
    page.resolve({ activity: [entry(2)], more: false });
  });

  it("drops a page that lands after a reopen, without freeing the newer load's guard", async () => {
    const { view, activity, days } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true });
    await view.open();
    const stale = deferred<ActivityPage>();
    activity.mockReturnValueOnce(stale.promise);
    void view.loadOlder();

    const fresh = deferred<ActivityPage>();
    activity.mockReturnValueOnce(fresh.promise);
    const reopened = view.open();
    stale.resolve({ activity: [entry(5)], more: false });
    await stale.promise;
    void view.loadOlder();
    expect(activity).toHaveBeenCalledTimes(3);

    fresh.resolve({ activity: [entry(0)], more: false });
    await reopened;
    expect(days()).toEqual(["2026-10-09"]);
  });

  it("chains loads while the list end stays in reach, and stops once it leaves", async () => {
    const { view, activity } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true })
      .mockResolvedValueOnce({ activity: [entry(1), entry(2)], more: true })
      .mockResolvedValueOnce({ activity: [entry(2), entry(3)], more: true });
    await view.open();
    await view.loadOlder();
    expect(frames.size).toBe(1);

    runFrames();
    await vi.waitFor(() => expect(frames.size).toBe(1));
    expect(activity).toHaveBeenCalledTimes(3);

    tailTop = 2000;
    runFrames();
    expect(activity).toHaveBeenCalledTimes(3);
  });

  it("cancels a chained load queued before a later load failed", async () => {
    const { view, activity } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true })
      .mockResolvedValueOnce({ activity: [entry(1), entry(2)], more: true })
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    await view.open();
    await view.loadOlder();
    expect(frames.size).toBe(1);
    // The list end scrolls into view before that frame runs, and this load fails.
    await view.loadOlder();
    runFrames();
    expect(activity).toHaveBeenCalledTimes(3);
  });

  it("ignores an observer callback that outlived its list", async () => {
    const { view, activity } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true });
    await view.open();
    const stale = FakeObserver.current!;
    view.close();
    stale.callback([{ isIntersecting: true }]);
    expect(activity).toHaveBeenCalledTimes(1);

    activity.mockResolvedValueOnce({ activity: [entry(2)], more: false });
    await view.open();
    stale.callback([{ isIntersecting: true }]);
    expect(activity).toHaveBeenCalledTimes(2);
  });

  it("offers Retry when the first load fails, and resumes from the day it held", async () => {
    const { view, activity, body, tail, days } = harness();
    const held = [entry(0), entry(0)];
    activity
      .mockResolvedValueOnce({ activity: held, more: true })
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    await view.open();
    expect(body.innerHTML).toBe("");
    expect(tail.innerHTML).toContain("The audit trail did not load.");
    expect(tail.innerHTML).toContain("data-act-retry");

    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: false });
    await view.loadOlder();
    expect(activity.mock.calls[2][1]).toBe(held[1]);
    expect(days()).toEqual(["2026-10-09", "2026-10-08"]);
    expect(tail.innerHTML).toBe("");
  });

  it("fails, without appending, when a pre-paging broker answers a cursor", async () => {
    const { view, activity, tail, days } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true });
    await view.open();
    // The port passed to an old broker: it ignores the cursor and repeats its newest page.
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)] });
    await view.loadOlder();
    expect(days()).toEqual(["2026-10-09"]);
    expect(tail.innerHTML).toContain("Older days did not load.");
    expect(tail.innerHTML).toContain("data-act-retry");
  });

  it("fails the first load too when the port changes hands while a day is held", async () => {
    const { view, activity, body, tail } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(0)], more: true })
      .mockResolvedValueOnce({ activity: [entry(0)] });
    await view.open();
    expect(body.innerHTML).toBe("");
    expect(tail.innerHTML).toContain("The audit trail did not load.");
  });

  it("builds a folded day's rows the first time it opens, and only then", async () => {
    const { view, activity } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: false });
    await view.open();
    const body = { childElementCount: 0, innerHTML: "" };
    // classList.toggle answers "still collapsed?": false means the day just opened.
    const day = { classList: { toggle: () => false }, querySelector: () => body };
    const head = {
      closest: () => day,
      setAttribute: vi.fn(),
      getAttribute: () => "2026-10-08",
    } as unknown as HTMLElement;
    view.toggleDay(head);
    expect(body.innerHTML).toContain('data-row="req_000000000002"');
    expect(body.innerHTML).not.toContain('data-row="req_000000000001"');

    body.childElementCount = 1;
    body.innerHTML = "kept";
    view.toggleDay(head);
    expect(body.innerHTML).toBe("kept");
  });

  it("shows a pre-paging broker's single page and never asks it again", async () => {
    const { view, activity, days } = harness();
    activity.mockResolvedValueOnce({ activity: [entry(0), entry(1)] });
    await view.open();
    expect(days()).toEqual(["2026-10-09", "2026-10-08"]);
    expect(FakeObserver.current).toBeNull();
    await view.loadOlder();
    expect(activity).toHaveBeenCalledTimes(1);
  });

  it("drops a chained load queued before the list closed", async () => {
    const { view, activity } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true })
      .mockResolvedValueOnce({ activity: [entry(1), entry(2)], more: true });
    await view.open();
    await view.loadOlder();
    view.close();
    runFrames();
    expect(activity).toHaveBeenCalledTimes(2);
  });
});

describe("ActivityView months", () => {
  it("folds a past month under one head and appends its later days inside it", async () => {
    const { view, activity, body } = harness();
    // T0 is Oct 9: two September days on the first page, a third on the next one.
    const thisMonth = entry(0);
    const sept30 = entry(9);
    const sept28 = entry(11);
    const sept20 = entry(19);
    activity
      .mockResolvedValueOnce({ activity: [thisMonth, sept30, sept28], more: true })
      .mockResolvedValueOnce({ activity: [sept20], more: false });
    await view.open();
    // The current month's day stands on its own; September arrives folded, under its name.
    expect(body.innerHTML).toContain('data-day="2026-10-09" aria-expanded="true"');
    expect(body.innerHTML).toContain('data-month="2026-09" aria-expanded="false"');
    expect(body.innerHTML).toContain("September 2026");
    const september = element();
    body.querySelector = (sel: string) =>
      sel.includes('data-month-key="2026-09"') ? september : null;
    await view.loadOlder();
    expect(september.innerHTML).toContain('data-day="2026-09-20"');
    expect(body.innerHTML.match(/data-month="2026-09"/g)).toHaveLength(1);
  });
});

describe("ActivityView load control", () => {
  it("ends the list on Load older days while older days exist, and on nothing once they do not", async () => {
    const { view, activity, tail } = harness();
    activity
      .mockResolvedValueOnce({ activity: [entry(0), entry(1)], more: true })
      .mockResolvedValueOnce({ activity: [entry(2)], more: false });
    await view.open();
    expect(tail.innerHTML).toContain("data-act-older");
    expect(tail.innerHTML).toContain("Load older days");
    await view.loadOlder();
    expect(tail.innerHTML).toBe("");
  });
});
