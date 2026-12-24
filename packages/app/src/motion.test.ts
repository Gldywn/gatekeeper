import { expect, it, vi } from "vitest";
import { arrivals, canHighlight, cleared, direction, finishSignals } from "./motion";

it("keeps direction across refresh, a tab change and a restored page", () => {
  const path: Parameters<typeof direction>[0] = [];
  const step = (key: string, tab = -1) => direction(path, { key, tab });
  expect(step("general", 0)).toBeUndefined();
  expect(step("agents", 2)).toBe("tab-right");
  expect(step("agents", 2)).toBeUndefined();
  expect(step("setup")).toBe("deeper");
  expect(step("agents", 2)).toBe("back");
  expect(step("access")).toBe("deeper");
  expect(step("access")).toBeUndefined();
  expect(step("agents", 2)).toBe("back");
  expect(step("general", 0)).toBe("tab-left");
});

it("finishes stale signals on cover and leaves real progress available to resume", () => {
  const make = (endTime: number) => ({
    effect: { getComputedTiming: () => ({ endTime }) },
    finish: vi.fn(),
  });
  const signal = make(840),
    progress = make(Infinity);
  vi.stubGlobal("document", { getAnimations: () => [signal, progress] });
  try {
    finishSignals();
    expect(signal.finish).toHaveBeenCalledOnce();
    expect(progress.finish).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("only signals new pending requests, independent of order and status changes", () => {
  const expiresAt = Date.now() + 60_000;
  const a = { id: "a", reference: "a1", expiresAt },
    b = { id: "b", reference: "b1", expiresAt };
  expect(arrivals([a, b], [b, a])).toEqual([]);
  expect(
    arrivals(
      [{ ...a, waiting: true }],
      [a, b, { id: "c", reference: "c1", expiresAt, startedAt: 1 }],
    ),
  ).toEqual([a, b]);
  const model = { name: "Model", model: "m" };
  const manual = { ...a, judging: { ...model, automatic: false } };
  const clean = { ...a, decision: { ...model, concerns: [] } };
  expect(arrivals([], [clean])).toEqual([clean]);
  expect(arrivals([manual], [clean])).toEqual([]);
  expect(arrivals([], [{ ...manual, expiresAt: Date.now() }, b])).toEqual([b]);
  expect(arrivals([], [manual, { ...b, judging: { ...model, automatic: true } }])).toEqual([
    manual,
  ]);
  expect(
    arrivals(
      [],
      [
        { ...a, hold: { kind: "view", name: null } },
        { ...a, decision: { ...model, concerns: ["insufficient_context"] } },
        { ...b, decision: { ...model, concerns: null } },
      ],
    ),
  ).toEqual([]);
  expect(arrivals([], [a, b])).toEqual([a, b]);
});

it("keeps a failed action still even when the model found no concerns", () => {
  const row = {
    id: "a",
    reference: "a2",
    expiresAt: Date.now() + 60_000,
    decision: { name: "Model", model: "m", concerns: [] },
  };
  expect(canHighlight(row, "a2")).toBe(false);
  expect(canHighlight({ ...row, stop: "error" })).toBe(false);
  expect(canHighlight(row, "a1")).toBe(true);
});

it("keeps a compact empty queue still unless every departed request succeeded", () => {
  const before = [{ id: "a" }, { id: "b" }];
  const history = new Map([["a", { state: "approved" }]]);
  const receipt = (id: string) => history.get(id);
  expect(cleared([], receipt)).toBe(false);
  expect(cleared(before, receipt)).toBe(false);
  history.set("b", { state: "failed" });
  expect(cleared(before, receipt)).toBe(false);
  history.set("b", { state: "approved" });
  expect(cleared(before, receipt)).toBe(true);
  expect(cleared(before)).toBe(true);
});
