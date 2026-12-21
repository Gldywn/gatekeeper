import assert from "node:assert/strict";
import test from "node:test";
import { observeActions } from "../src/components/analytics.ts";

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: (key) => storage.get(key) },
});

test("both Vercel hooks keep only known local paths and honor the opt-out", async () => {
  globalThis.window = {};
  globalThis.location = { origin: "https://example.com" };
  const checkbox = { checked: false };
  globalThis.document = {
    currentScript: { dataset: { paths: "why install" } },
    getElementById: () => checkbox,
  };
  await import("../src/layouts/privacy.js");
  for (const hook of [window.webAnalyticsBeforeSend, window.speedInsightsBeforeSend]) {
    const event = { url: "/why/?utm_source=test#install" };
    document.referrer = "https://example.org/";
    assert.equal(hook(event).url, "https://example.com/why/");
    assert.equal(hook({ url: "/?ref=test" }).url, "https://example.com/");
    assert.equal(hook({ url: "/unknown" }), null);
    assert.equal(hook({ url: "https://example.org/" }), null);
    document.referrer = "https://example.org/private";
    assert.equal(hook(event), null);
    document.referrer = "";
    storage.set("analytics-off", "1");
    assert.equal(hook(event), null);
    storage.clear();
    checkbox.checked = true;
    assert.equal(hook(event), null);
    checkbox.checked = false;
  }
});

test("copy and form health carry no data and respect a change of preference", () => {
  const events = [];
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

test("restarting the demo does not count a second use on the same page", () => {
  const events = [];
  globalThis.window = { va: (_, { name, data }) => events.push([name, data]) };
  const frame = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    querySelector: (selector) => (selector === "#demo iframe" ? frame : null),
  });
  observeActions();
  frame.dispatchEvent(new Event("load"));
  assert.deepEqual(events, []);
  frame.dispatchEvent(new Event("demo-used"));
  frame.dispatchEvent(new Event("load"));
  frame.dispatchEvent(new Event("demo-used"));
  assert.deepEqual(events, [["demo_used", undefined]]);
});
