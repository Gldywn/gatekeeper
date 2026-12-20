import assert from "node:assert/strict";
import { test } from "node:test";
import events from "../api/events.js";
import ping from "../api/ping.js";

process.env.VERCEL_URL = "usage.example.org";
delete process.env.VERCEL_WEB_ANALYTICS_ENDPOINT;
function send(route, data, type = "application/json", path = "/v1/events") {
  return route.fetch(
    new Request(new URL(path, "https://usage.example.org"), {
      method: "POST",
      headers: {
        "content-type": type,
        cookie: "private",
        "user-agent": "private",
        "x-forwarded-for": "192.0.2.1",
      },
      body: typeof data === "string" ? data : JSON.stringify(data),
    }),
  );
}

test("only the event name and checked values reach Analytics", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init]);
    return new Response(null, { status: 204 });
  });
  for (const [name, props] of [
    ["ping", { kind: "install", version: "0.1.0" }],
    ["ping", { kind: "day", version: "1.2.3" }],
    ["ping", { kind: "month", version: "1.0.0" }],
    ["ping", { kind: "day", version: "9999.9999.9999" }],
    ["day", { requests: "50+", age: "week-1" }],
    ["review", { auto: "off", denied: "most" }],
    ["setup_step", { step: "agent" }],
    ["agent", { client: "claude-code" }],
    ["model", { choice: "gemini-decision-2", auto_mode: "on" }],
    ["platform", { app: "1.3", macos: "26" }],
    ["platform", { app: "9999.9999", macos: "other" }],
    ["failure", { step: "update_verify" }],
  ]) {
    const response =
      name === "ping"
        ? await send(ping, props, "application/json", "/v1/ping")
        : await send(events, { name, props });
    assert.equal(response.status, 204);
    assert.equal(response.headers.has("access-control-allow-origin"), false);
    assert.equal(calls.length, 1);
    const [url, { body, headers }] = calls.pop();
    assert.equal(url, "https://usage.example.org/_vercel/insights/event");
    assert.equal(headers["x-vercel-ip"], "");
    assert.equal(headers["user-agent"], "Gatekeeper");
    assert.equal(headers.cookie, "");
    assert.equal(JSON.parse(body).en, name);
    assert.deepEqual(JSON.parse(body).ed, props);
  }
});

test("reject malformed, oversized and open-ended input before tracking", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  const data = { kind: "day", version: "1.0.0" };
  for (const body of [
    "{",
    null,
    [],
    { ...data, id: "private" },
    { ...data, version: "1.2.3-beta" },
    { ...data, version: "10000.1.1" },
    { ...data, version: "1.10000.1" },
    { ...data, version: "1.1.10000" },
    { ...data, kind: "event" },
    JSON.stringify(data).padEnd(513),
  ]) {
    assert.equal((await send(ping, body)).status, 400);
  }
  assert.equal((await send(ping, data, "text/plain")).status, 400);
  assert.equal((await send(ping, data, "application/json", "/v1/ping?id=1")).status, 400);
  assert.equal((await ping.fetch(new Request("https://usage.example.org/v1/ping"))).status, 400);
  const event = { name: "agent", props: { client: "other" } };
  for (const body of [
    data,
    { ...event, id: 1 },
    { ...event, name: "constructor" },
    { ...event, props: { client: "custom" } },
    { ...event, props: { client: "other", name: "extra" } },
    { name: "review", props: { auto: "some" } },
    { name: "day", props: { requests: 0, age: "later" } },
    { name: "model", props: { choice: "custom", auto_mode: "on" } },
    { name: "platform", props: { macos: "15", app: "1.2.3" } },
    { name: "platform", props: { macos: "15", app: "10000.1" } },
    { name: "platform", props: { macos: "15", app: "1.10000" } },
  ]) {
    assert.equal((await send(events, body)).status, 400);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await send(ping, JSON.stringify(data).padEnd(512))).status, 204);
  assert.equal(fetch.mock.callCount(), 1);
});
