import assert from "node:assert/strict";
import test from "node:test";
import { observeMotion } from "../src/components/motion.ts";

test("entrances play once, even if the first frame moves a block out of view", () => {
  const observers = [];
  globalThis.window = globalThis;
  globalThis.innerHeight = 800;
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      observers.push(this);
      this.notify = callback;
    }
    observed = new Set();
    observe = (target) => this.observed.add(target);
    unobserve = (target) => this.observed.delete(target);
  };
  function element(parentElement) {
    const attrs = new Map();
    return {
      parentElement,
      style: { setProperty: (key, value) => attrs.set(key, value) },
      hasAttribute: (key) => attrs.has(key),
      setAttribute: (key, value) => attrs.set(key, value),
      toggleAttribute: (key, on) => (on ? attrs.set(key, "") : attrs.delete(key)),
      removeAttribute: (key) => attrs.delete(key),
      attrs,
    };
  }
  const loop = element("section");
  const caption = element("demo");
  const first = element("table");
  const second = element("table");
  const skipped = element("table");
  const note = element("notes");
  const blocks = [caption, first, second, skipped, note];
  globalThis.document = {
    querySelectorAll: (selector) => (selector === "[data-loop]" ? [loop] : blocks),
  };
  observeMotion();
  const [loops, arrivals] = observers;
  const entry = (target, top) => ({
    target,
    isIntersecting: top < 704,
    boundingClientRect: { top, bottom: top + 50 },
  });
  arrivals.notify(blocks.map((el) => entry(el, el === caption ? 760 : 900)));
  assert.equal(caption.attrs.size, 0);
  assert.equal(arrivals.observed.has(caption), false);
  assert.equal(first.hasAttribute("data-wait"), true);
  arrivals.notify([entry(first, 700), entry(second, 700), entry(note, 700), entry(first, 801)]);
  assert.equal(first.hasAttribute("data-in"), true);
  assert.equal(first.hasAttribute("data-wait"), false);
  assert.equal(second.attrs.get("--order"), "1");
  assert.equal(note.hasAttribute("--order"), false);
  arrivals.notify([entry(skipped, -200)]);
  assert.equal(skipped.attrs.size, 0);
  assert.equal(arrivals.observed.size, 0);

  const play = (ratio) => {
    loops.notify([{ target: loop, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    return loop.hasAttribute("data-playing");
  };
  assert.deepEqual([0.01, 0, 0.01].map(play), [true, false, true]);
});
