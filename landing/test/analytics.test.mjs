import assert from "node:assert/strict";
import test from "node:test";
import { installCopied, waitlistFailed } from "../src/components/analytics.ts";

test("copy and form health carry no data and respect a change of preference", () => {
  const events = [];
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (key) => storage.get(key) },
  });
  globalThis.window = { va: (_, { name, data }) => events.push([name, data]) };

  installCopied();
  installCopied();
  storage.set("analytics-off", "1");
  waitlistFailed();
  storage.clear();
  waitlistFailed();
  assert.deepEqual(events, [
    ["install_copy", undefined],
    ["waitlist_failed", undefined],
  ]);
  window.va = () => {
    throw new Error("Blocked");
  };
  assert.doesNotThrow(waitlistFailed);
});
