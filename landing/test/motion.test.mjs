import assert from "node:assert/strict";
import test from "node:test";
import { observeMotion } from "../src/components/motion.ts";

test("arrivals stagger only visible siblings, then retire while loops can restart", () => {
  let notify;
  const observed = new Set();
  globalThis.window = globalThis;
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      notify = callback;
    }
    observe = (target) => observed.add(target);
    unobserve = (target) => observed.delete(target);
  };
  function element(parentElement) {
    const attrs = new Map();
    return {
      parentElement,
      style: { setProperty: (key, value) => attrs.set(key, value) },
      hasAttribute: (key) => attrs.has(key),
      setAttribute: (key, value) => attrs.set(key, value),
      removeAttribute: (key) => attrs.delete(key),
      toggleAttribute: (key, on) => (on ? attrs.set(key, "") : attrs.delete(key)),
      attrs,
    };
  }
  const first = element("table");
  const second = element("table");
  const third = element("table");
  const note = element("notes");
  const loop = element("section");
  loop.setAttribute("data-loop", "");
  globalThis.document = { querySelectorAll: () => [first, second, third, note, loop] };
  observeMotion();
  const show = (...visible) =>
    notify([...observed].map((target) => ({ target, isIntersecting: visible.includes(target) })));
  show(first, second, note, loop);
  assert.equal(first.hasAttribute("data-in"), true);
  assert.equal(second.attrs.get("--order"), "1");
  assert.equal(note.hasAttribute("--order"), false);
  assert.equal(loop.hasAttribute("data-playing"), true);
  show(third);
  assert.equal(third.hasAttribute("--order"), false);
  assert.equal(first.hasAttribute("data-in"), false);
  assert.equal(loop.hasAttribute("data-playing"), false);
  show(loop);
  assert.deepEqual([...observed], [loop]);
  assert.equal(loop.hasAttribute("data-playing"), true);
});
