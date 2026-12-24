import { expect, it } from "vitest";
import { direction } from "./motion";

it("keeps direction across refresh, a tab change and a restored page", () => {
  const path: Parameters<typeof direction>[0] = [];
  const step = (key: string, tab = -1) => direction(path, { key, tab });
  expect(step("general", 0)).toBeUndefined();
  expect(step("agents", 2)).toBe("tab-right");
  expect(step("agents", 2)).toBeUndefined();
  expect(step("access")).toBe("deeper");
  expect(step("access")).toBeUndefined();
  expect(step("agents", 2)).toBe("back");
  expect(step("general", 0)).toBe("tab-left");
});
