import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { absence, needsPerson } from "./absence";
import { localReviews, type Review } from "./review";

const NOON = Date.UTC(2026, 0, 5, 12);
let page: EventTarget;
beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  page = new EventTarget();
  vi.stubGlobal("window", page);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const send = (type: string, screenX = 0) =>
  page.dispatchEvent(Object.assign(new Event(type), { screenX, screenY: 0 }));

it("begins a minute after the last move, not a moment before", () => {
  const begins = vi.fn();
  const { away } = absence(begins);
  vi.advanceTimersByTime(59_000);
  send("pointermove", 1);
  vi.advanceTimersByTime(59_999);
  expect(away()).toBe(false);
  expect(begins).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(away()).toBe(true);
  // Requests that come later are looked at as they come, not on another timer.
  vi.advanceTimersByTime(600_000);
  expect(begins).toHaveBeenCalledOnce();
});

it.each(["pointerdown", "wheel", "keydown", "pointermove"])("ends with a %s", (type) => {
  const begins = vi.fn();
  const { away } = absence(begins);
  vi.advanceTimersByTime(60_000);
  send(type, 1);
  expect(away()).toBe(false);
  vi.advanceTimersByTime(60_000);
  expect(away()).toBe(true);
  expect(begins).toHaveBeenCalledTimes(2);
});

it("ignores a move that comes from a layout under a still pointer", () => {
  const { away } = absence(() => {});
  send("pointermove", 1);
  vi.advanceTimersByTime(30_000);
  send("pointermove", 1);
  vi.advanceTimersByTime(30_000);
  expect(away()).toBe(true);
});

it("reads after a notice every two seconds at most, only while hidden and away", () => {
  const read = vi.fn();
  const { prepare } = absence(read);
  const page = { hidden: true };
  vi.stubGlobal("document", page);
  prepare();
  vi.advanceTimersByTime(60_000);
  // Only the end of the minute. The notice came too early.
  expect(read).toHaveBeenCalledOnce();
  for (let i = 0; i < 40; i++) {
    prepare();
    vi.advanceTimersByTime(100);
  }
  expect(read).toHaveBeenCalledTimes(3);
  page.hidden = false;
  prepare();
  vi.advanceTimersByTime(10_000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("counts the time the Mac slept, until the person moves", () => {
  const { away } = absence(() => {});
  vi.advanceTimersByTime(20_000);
  // Timers stop during sleep, the wall clock does not.
  vi.setSystemTime(NOON + 3_600_000);
  expect(away()).toBe(true);
  send("pointermove", 1);
  expect(away()).toBe(false);
});

const row = (id: string, more: Partial<Review> = {}): Review => ({
  id,
  reference: id,
  profileId: "billing",
  destinationRevision: "now",
  sql: "SELECT 1",
  sessionId: "agent",
  session: null,
  createdAt: 1,
  expiresAt: NOON + 60_000,
  ...more,
});

it("keeps what only the person can settle, on the open connection, oldest first", () => {
  const rows = [
    row("newest", { createdAt: 9 }),
    row("settled", { createdAt: 1 }),
    row("elsewhere", { createdAt: 2, profileId: "analytics" }),
    row("running", { createdAt: 3, startedAt: NOON }),
    row("connecting", { createdAt: 4, waiting: true }),
    row("expired", { createdAt: 5, expiresAt: NOON }),
    row("judged", { createdAt: 6, judging: { model: "m", name: "M", automatic: true } }),
    row("advised", { createdAt: 7, judging: { model: "m", name: "M", automatic: false } }),
  ];
  const billing = { profileId: "billing", destinationRevision: "now" };
  const settled = (id: string) => id === "settled";
  const open = localReviews(rows, billing, undefined, settled).filter(needsPerson);
  expect(open.map((r) => r.id)).toEqual(["advised", "newest"]);
  const analytics = { ...billing, profileId: "analytics" };
  expect(
    localReviews(rows, analytics)
      .filter(needsPerson)
      .map((r) => r.id),
  ).toEqual(["elsewhere"]);
});
