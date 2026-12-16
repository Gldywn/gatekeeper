import assert from "node:assert/strict";
import test from "node:test";
import { BlobServiceRateLimited } from "@vercel/blob";
import { collect } from "../api/survey.ts";
import { mountSurvey } from "../src/components/survey.ts";
import { sendAnswers } from "../src/components/waitlist.ts";
import { databases, systems } from "../src/survey-options.js";

const human = async () => ({ isBot: false });
function request(body, type = "application/json") {
  return new Request("https://example.com/api/survey", {
    method: "POST",
    headers: { "Content-Type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("only fixed options reach BotID and storage", async (t) => {
  const store = { put: t.mock.fn() };
  const verify = t.mock.fn(human);
  for (const bad of [
    "{",
    null,
    [],
    {},
    1,
    { databases: [] },
    { os: null },
    { os: ["Mac"] },
    { os: "mac" },
    { os: "Windows", databases: "SQLite" },
    { databases: ["MySQL", "MySQL"] },
    { databases: [null] },
    { os: "Linux", email: "alex@example.com" },
    { os: "alex@example.com" },
    { databases: ["alex@example.com"] },
    { databases: ["Other"], text: "Postgres" },
    { databases: [...databases, "Other"] },
    '{"__proto__":{},"os":"Mac"}',
  ]) {
    assert.equal((await collect(request(bad), store, verify)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await collect(request("{}", "text/plain"), store, verify)).status, 415);
  assert.equal((await collect(request(" ".repeat(600)), store, verify)).status, 413);
  const alias = new Request("https://example.com/api/survey/", request({ os: "Mac" }));
  assert.equal((await collect(alias, store, verify)).status, 404);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(store.put.mock.callCount(), 0);
});

test("BotID Basic fails closed without writing or logging answers", async (t) => {
  const store = { put: t.mock.fn() };
  const log = t.mock.method(console, "error", () => {});
  const bot = t.mock.fn(async () => ({ isBot: true }));
  const submit = (verify) => collect(request({ os: "Linux" }), store, verify);
  assert.equal((await submit(bot)).status, 403);
  assert.equal(bot.mock.calls[0].arguments[0].advancedOptions.checkLevel, "basic");
  assert.equal((await submit(async () => ({}))).status, 503);
  assert.equal((await submit(async () => Promise.reject(new Error("Linux")))).status, 503);
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const stalled = submit(() => new Promise(() => {}));
  setImmediate(() => controller.abort());
  assert.equal((await stalled).status, 503);
  assert.equal(store.put.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 3);
  for (const call of log.mock.calls)
    assert.deepEqual(call.arguments, ["Survey BotID check failed."]);
});

test("only choices travel from the form into separate private answer files", async (t) => {
  const store = { put: t.mock.fn() };
  const paths = new Set();
  const post = t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(path, "/api/survey");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    return collect(new Request(new URL(path, "https://example.com"), options), store, human);
  });
  const entries = [
    ...systems.map((os) => ({ os, databases: [] })),
    { databases },
    { os: "Mac", databases: ["MySQL", "SQLite"] },
  ];
  for (const entry of entries) {
    const form = new FormData();
    form.set("email", "alex@example.com");
    if (entry.os) form.set("os", entry.os);
    for (const db of entry.databases) form.append("databases", db);
    assert.equal(await sendAnswers(form), "success");
    const [path, body, { abortSignal, ...options }] = store.put.mock.calls.at(-1).arguments;
    assert.deepEqual(JSON.parse(post.mock.calls.at(-1).arguments[1].body), entry);
    assert.deepEqual(JSON.parse(body), entry);
    assert.match(path, /^survey\/v1\/[a-f0-9-]{36}\.json$/);
    paths.add(path);
    assert.deepEqual(options, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "application/json",
    });
    assert.ok(abortSignal instanceof AbortSignal);
  }
  assert.equal(paths.size, entries.length);
  store.put.mock.mockImplementation(async () => {
    throw new BlobServiceRateLimited();
  });
  assert.equal((await collect(request(entries[0]), store, human)).status, 429);
});

function visit(t, storage, hash = "") {
  const element = (props = {}) => Object.assign(new EventTarget(), props);
  const button = element({ disabled: true });
  const choice = element();
  const close = element({
    focus: t.mock.fn(() => {
      document.activeElement = close;
    }),
  });
  const thanks = element({ classList: { remove: t.mock.fn() }, querySelector: () => thanks });
  const error = element();
  const toggle = element({ setAttribute() {}, focus() {} });
  const form = element({
    querySelector: (selector) =>
      ({
        button,
        p: error,
        ":checked": choice,
        ":focus-visible": document.activeElement === choice ? choice : null,
      })[selector],
    querySelectorAll: () => [],
    reset() {},
    contains: (target) => target === choice || target === button,
  });
  const panel = element({
    hidden: true,
    contains: (target) => target === close || form.contains(target),
    querySelector: (selector) =>
      ({ ".summary": toggle, ".close": close, form, ".thanks": thanks })[selector],
    getBoundingClientRect: () => ({ top: 500 }),
  });
  const control = {
    getBoundingClientRect: () => ({ top: 100, bottom: 150 }),
    offsetHeight: 50,
    contains: (target) => target.control,
  };
  globalThis.window = element({ setTimeout: t.mock.fn() });
  globalThis.location = { hash };
  globalThis.document = element({
    body: element(),
    activeElement: choice,
    documentElement: { style: { removeProperty() {} } },
    getElementById: (id) => (id === "mac-waitlist" ? control : null),
    querySelector: () => control,
  });
  globalThis.innerHeight = 800;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  const send = t.mock.fn(async () => "success");
  mountSurvey(panel, send);
  return { panel, form, close, toggle, send, button, thanks, error, window: globalThis.window };
}

test("leave section jumps alone but keep signup and privacy controls clear", (t) => {
  const { form } = visit(t, { getItem: () => null }, "#survey");
  globalThis.HTMLElement = class extends EventTarget {};
  const scroll = t.mock.fn();
  function focus(control) {
    const target = Object.assign(new HTMLElement(), {
      control,
      getBoundingClientRect: () => ({ bottom: 700 }),
      scrollIntoView: scroll,
    });
    const event = new Event("focusin");
    Object.defineProperty(event, "target", { value: target });
    document.dispatchEvent(event);
  }
  focus(false);
  assert.equal(scroll.mock.callCount(), 0);
  assert.equal(form.hidden, false);
  focus(true);
  assert.equal(scroll.mock.callCount(), 1);
  assert.equal(form.hidden, true);
});

test("closing suppresses the panel on signup, in other tabs and on a direct return", (t) => {
  const storage = new Map();
  storage.setItem = storage.set;
  storage.getItem = storage.get;
  const other = visit(t, storage);
  const { panel, form, close, send } = visit(t, storage);
  assert.equal(panel.hidden, false);
  assert.equal(form.hidden, true);
  document.dispatchEvent(new Event("waitlist-joined"));
  assert.equal(form.hidden, false);
  close.dispatchEvent(new Event("click"));
  document.dispatchEvent(new Event("waitlist-joined"));
  assert.equal(panel.hidden, true);
  assert.equal(send.mock.callCount(), 0);
  other.window.dispatchEvent(new Event("storage"));
  assert.equal(other.panel.hidden, true);
  assert.equal(visit(t, storage, "#survey").panel.hidden, true);
  assert.equal(visit(t, storage).panel.hidden, true);
});

test("a failed answer can be retried and only success persists", async (t) => {
  const storage = new Map();
  storage.setItem = storage.set;
  storage.getItem = storage.get;
  const { panel, form, send, button, thanks, error, close } = visit(t, storage, "#survey");
  assert.equal(panel.hidden, false);
  assert.equal(form.hidden, false);
  assert.equal(button.disabled, true);
  form.dispatchEvent(new Event("change"));
  assert.equal(button.disabled, false);
  send.mock.mockImplementationOnce(async () => "error");
  const original = globalThis.FormData;
  t.after(() => {
    globalThis.FormData = original;
  });
  globalThis.FormData = class {};
  form.dispatchEvent(new Event("submit"));
  await Promise.resolve();
  assert.match(error.textContent, /Try again/);
  assert.equal(storage.size, 0);
  form.dispatchEvent(new Event("submit"));
  form.dispatchEvent(new Event("submit"));
  await Promise.resolve();
  assert.equal(send.mock.callCount(), 2);
  assert.equal(thanks.textContent, "Thanks for your answers.");
  assert.equal(close.focus.mock.callCount(), 1);
  assert.equal(document.activeElement, close);
  assert.deepEqual([...storage.values()], ["1"]);
  assert.equal(visit(t, storage, "#survey").panel.hidden, true);
  assert.equal(visit(t, storage).panel.hidden, true);
});
