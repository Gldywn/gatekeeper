import assert from "node:assert/strict";
import test from "node:test";
import { subscribe } from "../src/components/waitlist.ts";

test("the waitlist sends only the email and requires explicit confirmation from Loops", async (t) => {
  let response = Response.json({ success: true });
  const post = t.mock.method(globalThis, "fetch", async () => response);
  const data = new FormData();
  data.set("email", "alex+mac@example.com");
  assert.equal(await subscribe("<YOUR_FORM_ID>", data), "error");
  data.set("website", "bot");
  await subscribe("example", data);
  assert.equal(post.mock.callCount(), 0);

  data.set("website", "");
  assert.equal(await subscribe("example", data), "success");
  const [url, options] = post.mock.calls[0].arguments;
  assert.equal(url, "https://app.loops.so/api/newsletter-form/example");
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "omit");
  assert.equal(options.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(String(options.body), "email=alex%2Bmac%40example.com");

  response = new Response(null, { status: 429 });
  assert.equal(await subscribe("example", data), "limited");
  response = Response.json({ success: false, message: "Invalid email" }, { status: 400 });
  assert.equal(await subscribe("example", data), "invalid");
  response = Response.json({ success: false });
  assert.equal(await subscribe("example", data), "error");
  response = new Response("Unavailable", { status: 500 });
  assert.equal(await subscribe("example", data), "error");
  post.mock.mockImplementation(() => Promise.reject(new TypeError("Offline")));
  assert.equal(await subscribe("example", data), "error");
});
