import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guardScreenClicks, revealTogether } from "./readiness";

function region() {
  return {
    inert: false,
    ariaBusy: null,
    isConnected: true,
    append: vi.fn(),
  } as unknown as HTMLElement;
}

const remove = vi.fn();
const show = vi.fn();
const wait = (ms: number) =>
  new Promise<() => void>((resolve) => setTimeout(() => resolve(show), ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: () => ({ setAttribute: vi.fn(), remove }) });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 16));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps a mouse sequence on its first screen without blocking repeated keyboard clicks", () => {
  const main = Object.assign(new EventTarget(), { firstElementChild: {} });
  guardScreenClicks(main as HTMLElement);
  const save = vi.fn();
  const send = (type: string, detail: number) =>
    main.dispatchEvent(new CustomEvent(type, { detail, cancelable: true }));
  send("click", 1);
  main.firstElementChild = {};
  main.addEventListener("click", save);
  for (const type of ["mousedown", "click", "dblclick"]) expect(send(type, 2)).toBe(false);
  expect(send("click", 3)).toBe(false);
  expect(save).not.toHaveBeenCalled();
  send("click", 0);
  send("click", 0);
  expect(save).toHaveBeenCalledTimes(2);
  expect(send("click", 1)).toBe(true);
  expect(send("mousedown", 2)).toBe(true);
  expect(send("click", 2)).toBe(true);
});

it("commits once without a loader when all parts arrive quickly", async () => {
  const panel = region();
  const result = revealTogether(panel, async () => {
    await Promise.all([wait(10), wait(150)]);
    return show;
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(show).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60);
  await result;
  expect(panel.append).not.toHaveBeenCalled();
  expect(show).toHaveBeenCalledTimes(1);
  expect(panel.inert).toBe(false);
  expect(panel.ariaBusy).toBeNull();
});

it("holds an already visible cover for its minimum and paints only the latest request", async () => {
  const panel = region();
  const stale = revealTogether(panel, () => wait(700));
  await vi.advanceTimersByTimeAsync(180);
  expect(panel.inert).toBe(true);
  expect(panel.ariaBusy).toBe("true");
  expect(panel.append).toHaveBeenCalledTimes(1);
  const latest = vi.fn();
  const current = revealTogether(panel, async () => latest);
  await vi.advanceTimersByTimeAsync(355);
  expect(latest).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await current).toBe(true);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  await vi.runAllTimersAsync();
  expect(await stale).toBe(false);
  expect(show).not.toHaveBeenCalled();
});

it("drops a stale failure, even if it is waiting for the visible indicator", async () => {
  const panel = region();
  const failed = revealTogether(panel, async () => {
    await wait(200);
    throw Error("previous connection");
  });
  await vi.advanceTimersByTimeAsync(250);
  const current = revealTogether(panel, async () => show);
  const both = expect(Promise.all([failed, current])).resolves.toEqual([false, true]);
  await vi.runAllTimersAsync();
  await both;
  expect(show).toHaveBeenCalledTimes(1);
});

it("does not paint over a replacement screen", async () => {
  const panel = region();
  const result = revealTogether(panel, () => wait(100));
  Object.assign(panel, { isConnected: false });
  await vi.runAllTimersAsync();
  expect(show).not.toHaveBeenCalled();
  expect(await result).toBe(false);
  expect(panel.inert).toBe(false);
});

it("restores a failed region and leaves a concurrent region alone", async () => {
  const panel = region();
  panel.inert = true;
  panel.ariaBusy = "false";
  const sidebar = region();
  const error = revealTogether(panel, async () => {
    await wait(600);
    throw Error("unavailable");
  });
  const slow = revealTogether(sidebar, () => wait(900));
  const failed = expect(error).rejects.toThrow("unavailable");
  await vi.advanceTimersByTimeAsync(600);
  await failed;
  expect(panel.inert).toBe(true);
  expect(panel.ariaBusy).toBe("false");
  expect(remove).toHaveBeenCalledTimes(1);
  expect(sidebar.inert).toBe(true);
  expect(show).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  await slow;
  expect(sidebar.inert).toBe(false);
  expect(show).toHaveBeenCalledTimes(1);
});
