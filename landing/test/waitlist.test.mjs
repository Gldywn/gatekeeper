import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { BlobError, BlobServiceRateLimited, head, put } from "@vercel/blob";
import { checkBotId } from "botid/server";
import { signup } from "../api/waitlist.ts";
import { subscribe } from "../src/components/waitlist.ts";

process.env.NODE_ENV = "development";

function request(email) {
  return new Request("https://example.com/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

test("BotID rejects bots and failed checks before either Blob call", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const store = { put: t.mock.fn(), head: t.mock.fn() };
  const bot = t.mock.fn((options) =>
    checkBotId({
      ...options,
      developmentOptions: { ...options.developmentOptions, bypass: "BAD-BOT" },
    }),
  );
  const send = (verify) => signup(request("alex@example.com"), store, verify);
  assert.equal((await send(bot)).status, 403);
  assert.equal(log.mock.callCount(), 0);
  assert.equal(bot.mock.calls[0].arguments[0].advancedOptions.checkLevel, "basic");
  assert.equal((await send(async () => Promise.reject(new Error("Offline")))).status, 503);
  assert.equal((await send(async () => ({}))).status, 503);
  assert.equal(log.mock.callCount(), 2);
  assert.deepEqual(log.mock.calls[0].arguments, ["Waitlist BotID check failed."]);
  assert.equal(store.put.mock.callCount(), 0);
  assert.equal(store.head.mock.callCount(), 0);
});

test("a stalled BotID check logs a verification failure before storage", {
  timeout: 1000,
}, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const store = { put: t.mock.fn(), head: t.mock.fn() };
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const response = await signup(request("alex@example.com"), store, () => {
    controller.abort();
    return new Promise(() => {});
  });
  assert.equal(response.status, 503);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls[0].arguments, ["Waitlist BotID check failed."]);
  assert.equal(store.put.mock.callCount(), 0);
  assert.equal(store.head.mock.callCount(), 0);
});

test("Blob retries each unavailable operation once and logs before the function stops", {
  timeout: 12000,
}, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const methods = [];
  const api = createServer((req, res) => {
    methods.push(req.method);
    res.writeHead(503).end(JSON.stringify({ error: { code: "service_unavailable" } }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${api.address().port}`;
  t.after(() => {
    api.close();
    delete process.env.VERCEL_BLOB_API_URL;
  });
  const auth = { oidcToken: "test", storeId: "test" };
  const response = await signup(request("alex@example.com"), {
    put: (path, body, options) => put(path, body, { ...options, ...auth }),
    head: (path, options) => head(path, { ...options, ...auth }),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(methods, ["PUT", "PUT", "GET", "GET"]);
  assert.equal(log.mock.callCount(), 1);
});

test("a stalled write is aborted in time to log without starting a lookup", {
  timeout: 12000,
}, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const store = {
    put: async (_path, _body, { abortSignal }) => {
      await once(abortSignal, "abort");
      abortSignal.throwIfAborted();
    },
    head: t.mock.fn(),
  };
  const response = await signup(request("alex@example.com"), store);
  assert.equal(response.status, 503);
  assert.equal(store.head.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 1);
});

test("the form times out even if BotID is still waiting for its script", {
  timeout: 1000,
}, async (t) => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const post = t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  const result = subscribe(new FormData());
  controller.abort();
  assert.equal(await result, "error");
  assert.equal(timeout.mock.calls[0].arguments[0], 15000);
  assert.equal(post.mock.calls[0].arguments[1].signal, controller.signal);
});

test("the waitlist keeps one private file per email and platform and never returns its contents", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const files = new Map();
  const store = {
    put: t.mock.fn(async (path, body) => {
      if (files.has(path)) throw new Error("Already exists");
      files.set(path, body);
    }),
    head: t.mock.fn(async (path) => {
      if (!files.has(path)) throw new Error("Missing");
      return { pathname: path };
    }),
  };
  const post = t.mock.method(globalThis, "fetch", async (path, options) => {
    return signup(new Request(new URL(path, "https://example.com"), options), store);
  });
  const form = new FormData();
  form.set("email", "  Alex.O'Neil-Smith+Mac@Example.com ");
  form.set("website", "bot");
  assert.equal(await subscribe(form), "success");
  form.set("website", "");
  assert.equal(store.put.mock.callCount(), 0);

  assert.equal(await subscribe(form), "success");
  const [url, options] = post.mock.calls[1].arguments;
  assert.equal(url, "/api/waitlist");
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "omit");
  const path = "waitlist/alex.o'neil-smith+mac@example.com";
  const date = files.get(path);
  assert.equal(new Date(date).toISOString(), date);
  assert.equal(store.head.mock.callCount(), 0);
  const { abortSignal, ...optionsUsed } = store.put.mock.calls[0].arguments[2];
  assert.ok(abortSignal instanceof AbortSignal);
  assert.deepEqual(optionsUsed, {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: "text/plain",
  });
  form.set("email", "alex.o'neil-smith+mac@example.com");
  assert.equal(await subscribe(form), "success");
  assert.equal(store.head.mock.callCount(), 1);
  assert.equal(
    store.head.mock.calls[0].arguments[1].abortSignal,
    store.put.mock.calls[1].arguments[2].abortSignal,
  );
  assert.deepEqual([...files], [[path, date]]);
  const response = await post.mock.calls[2].result;
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");

  form.set("platform", "windows");
  assert.equal(await subscribe(form), "success");
  const windowsPath = "waitlist/windows/alex.o'neil-smith+mac@example.com";
  const windowsDate = files.get(windowsPath);
  assert.equal(new Date(windowsDate).toISOString(), windowsDate);
  assert.equal(await subscribe(form), "success");
  assert.equal(store.head.mock.calls.at(-1).arguments[0], windowsPath);
  form.set("platform", "mac");
  assert.equal(await subscribe(form), "success");
  form.set("platform", "../mac");
  assert.equal(await subscribe(form), "invalid");
  assert.deepEqual(
    [...files],
    [
      [path, date],
      [windowsPath, windowsDate],
    ],
  );
  assert.equal(store.head.mock.callCount(), 3);
  store.head.mock.resetCalls();
  form.delete("platform");
  form.set("email", "other@example.com");
  store.put.mock.mockImplementation(async () => {
    throw new BlobServiceRateLimited();
  });
  assert.equal(await subscribe(form), "limited");
  assert.equal(store.head.mock.callCount(), 0);
  store.put.mock.mockImplementation(async () => {
    throw new BlobError("Unavailable for waitlist/other@example.com");
  });
  store.head.mock.mockImplementationOnce(async () => {
    throw new BlobServiceRateLimited();
  });
  assert.equal(await subscribe(form), "limited");
  assert.equal(log.mock.callCount(), 0);
  assert.equal(await subscribe(form), "error");
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments.join(" "), /BlobError/);
  assert.doesNotMatch(log.mock.calls[0].arguments.join(" "), /other@example/);
  post.mock.mockImplementation(async () => {
    throw new TypeError("Offline");
  });
  assert.equal(await subscribe(form), "error");
});

test("invalid addresses and malformed requests never reach storage", async (t) => {
  const store = { put: t.mock.fn(), head: t.mock.fn() };
  const send = (body, type = "application/json") =>
    signup(
      new Request("https://example.com/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": type },
        body,
      }),
      store,
    );
  assert.equal((await send("{}", "text/plain")).status, 415);
  assert.equal((await send("{")).status, 400);
  for (const email of [
    null,
    123,
    [],
    "",
    "alex",
    "a@b",
    "a@@b.com",
    ".a@example.com",
    "a..b@example.com",
    "a b@example.com",
    "../a@example.com",
    "a%2fb@example.com",
    "=1+2@example.com",
    "+1@example.com",
    "-1@example.com",
    ...[..."!$&*=^`{|}~"].map((char) => `a${char}b@example.com`),
    "a@-example.com",
    "a@example..com",
    "a@b.example\nother@example.com",
    `${"a".repeat(65)}@example.com`,
    `a@${"b".repeat(64)}.com`,
    `a@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(61)}`,
  ]) {
    assert.equal((await send(JSON.stringify({ email }))).status, 400, String(email));
  }
  assert.equal(store.put.mock.callCount(), 0);
  assert.equal(store.head.mock.callCount(), 0);
});
