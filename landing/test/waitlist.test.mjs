import assert from "node:assert/strict";
import test from "node:test";
import { BlobError, BlobServiceRateLimited } from "@vercel/blob";
import { signup } from "../api/waitlist.ts";
import { subscribe } from "../src/components/waitlist.ts";

test("the waitlist keeps one private file per email and never returns its contents", async (t) => {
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
  form.set("email", "  Alex+Mac@Example.com ");
  form.set("website", "bot");
  assert.equal(await subscribe(form), "success");
  form.set("website", "");
  assert.equal(store.put.mock.callCount(), 0);

  assert.equal(await subscribe(form), "success");
  const [url, options] = post.mock.calls[1].arguments;
  assert.equal(url, "/api/waitlist");
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "omit");
  const path = "waitlist/alex+mac@example.com";
  const date = files.get(path);
  assert.equal(new Date(date).toISOString(), date);
  assert.equal(store.head.mock.callCount(), 0);
  assert.deepEqual(store.put.mock.calls[0].arguments[2], {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: "text/plain",
  });
  form.set("email", "alex+mac@example.com");
  assert.equal(await subscribe(form), "success");
  assert.equal(store.head.mock.callCount(), 1);
  assert.deepEqual([...files], [[path, date]]);
  const response = await post.mock.calls[2].result;
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");

  form.set("email", "other@example.com");
  store.put.mock.mockImplementation(async () => {
    throw new BlobServiceRateLimited();
  });
  assert.equal(await subscribe(form), "limited");
  assert.equal(store.head.mock.callCount(), 1);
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
