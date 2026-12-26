import { track } from "@vercel/analytics/server";

const ratio = ["none", "some", "most"];
const events = {
  day: {
    requests: ["0", "1-9", "10-49", "50+"],
    age: ["week-1", "weeks-2-4", "months-2-3", "later"],
  },
  review: { auto: ["off", ...ratio], denied: ratio },
  setup_step: { step: ["connection", "agent", "first_request", "first_decision"] },
  agent: { client: ["claude-code", "codex-cli", "opencode", "other"] },
  model: {
    choice: ["none", "jev-1.13.0", "jev-1.16.0", "gemini-decision-2"],
    auto_mode: ["on", "off"],
  },
  platform: {
    app: /^(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})$/,
    macos: ["13", "14", "15", "26", "other"],
  },
  failure: {
    step: [
      "service_start",
      "update_download",
      "update_verify",
      "update_install",
      "model_download",
      "model_check",
      "connection_test",
    ],
  },
};
const ping = {
  kind: ["install", "month", "day"],
  version: /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/,
};

function matches(object, shape) {
  return (
    object &&
    typeof object === "object" &&
    !Array.isArray(object) &&
    Object.keys(object).length === Object.keys(shape).length &&
    Object.entries(shape).every(([key, allowed]) => {
      const value = object[key];
      return (
        typeof value === "string" &&
        (Array.isArray(allowed) ? allowed.includes(value) : allowed.test(value))
      );
    })
  );
}

async function parse(request) {
  if (
    request.method !== "POST" ||
    !request.body ||
    new URL(request.url).search ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type")) ||
    Number(request.headers.get("content-length")) > 512
  )
    return;
  const bytes = new Uint8Array(512);
  let length = 0;
  for await (const chunk of request.body) {
    if (chunk.length > bytes.length - length) return;
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
}

export async function receive(request, route) {
  const body = await parse(request).catch(() => undefined);
  const isPing = route === "ping";
  const valid = isPing
    ? matches(body, ping)
    : typeof body?.name === "string" &&
      Object.hasOwn(events, body.name) &&
      Object.keys(body).length === 2 &&
      matches(body.props, events[body.name]);
  if (!valid || !(process.env.VERCEL_WEB_ANALYTICS_ENDPOINT || process.env.VERCEL_URL)) {
    return new Response(null, { status: 400 });
  }
  // Without explicit headers the SDK takes the visitor's metadata from the request context.
  await track(isPing ? "ping" : body.name, isPing ? body : body.props, {
    headers: { "user-agent": "Gatekeeper", "x-forwarded-for": "", cookie: "" },
  });
  return new Response(null, { status: 204 });
}
