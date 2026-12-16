import assert from "node:assert/strict";
import test from "node:test";
import { observeActions } from "../src/components/analytics.ts";

test("copy and form health carry no data and respect a change of preference", () => {
  const events = [];
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (key) => storage.get(key) },
  });
  globalThis.window = { va: (_, { name, data }) => events.push([name, data]) };
  globalThis.document = Object.assign(new EventTarget(), { querySelector: () => null });
  observeActions();

  document.dispatchEvent(new Event("install-copied"));
  document.dispatchEvent(new Event("install-copied"));
  storage.set("analytics-off", "1");
  document.dispatchEvent(new Event("waitlist-failed"));
  storage.clear();
  document.dispatchEvent(new Event("waitlist-failed"));
  assert.deepEqual(events, [
    ["install_copy", undefined],
    ["waitlist_failed", undefined],
  ]);
  window.va = () => {
    throw new Error("Blocked");
  };
  document.dispatchEvent(new Event("waitlist-failed"));
});
