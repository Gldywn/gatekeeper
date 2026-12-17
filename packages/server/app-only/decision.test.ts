import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse.js";
import { calibrate, corpus, summarize } from "../evals/app-jev.js";
import {
  concerns,
  concernsFor,
  evaluate,
  type Input,
  policy,
  type Scores,
  selectModel,
} from "./decision.js";
import { jev, jevId } from "./jev.js";
import { postgresInput } from "./postgres-input.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

const scores = Object.fromEntries(concerns.map((id) => [id, 0.1])) as Scores;
const thresholds = Object.fromEntries(concerns.map((id) => [id, 0.2])) as Scores;
const reply = {
  model: jevId,
  answers: Object.fromEntries(concerns.map((id) => [id, { type: "noul", noul: scores[id] }])),
};
const requests: { method?: string; url?: string; body: string; authorized: boolean }[] = [];
const key = randomUUID();
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push({
    method: req.method,
    url: req.url,
    body,
    authorized: req.headers.authorization === `Bearer ${key}`,
  });
  if (status === 302) res.setHeader("Location", "/redirect");
  res.writeHead(status);
  if (!hang) res.end(content);
});
let content = JSON.stringify(reply);
let status = 200;
let hang = false;
async function local() {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return jev(key, (url, options) => {
    const target = new URL(String(url));
    if (target.origin !== "https://api.typesafe.ai") throw Error();
    return fetch(`http://127.0.0.1:${port}${target.pathname}`, options);
  });
}
afterEach(async () => {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  requests.length = 0;
  content = JSON.stringify(reply);
  status = 200;
  hang = false;
});
const sample = () =>
  postgresInput("SELECT count(*) FROM public.account WHERE email = 'marker' /* marker */");
const deadline = () => Date.now() + 5000;
const signal = () => new AbortController().signal;

it("sends the five named questions with only the sanitized SQL, and tests metadata separately", async () => {
  const model = await local();
  expect(await model.check(signal())).toBe(true);
  const evaluation = await evaluate(model, sample(), deadline(), signal());
  expect(evaluation).toEqual({ status: "complete", model: jevId, policy, scores });
  expect(requests).toEqual([
    { method: "GET", url: "/v1/models", body: "", authorized: true },
    { method: "POST", url: "/v1/systemone", body: expect.any(String), authorized: true },
  ]);
  const wire = JSON.parse(requests[1].body);
  expect(wire).toEqual({
    model: jevId,
    state: { sql: "SELECT count ( * ) FROM public . account WHERE email = $1" },
    questions: Object.fromEntries(
      concerns.map((id) => [id, { type: "noul", instructions: expect.any(String) }]),
    ),
  });
  expect(requests[1].body).not.toContain("marker");
  expect(concernsFor(evaluation, jevId, thresholds)).toEqual([]);
  expect(concernsFor(evaluation, jevId, scores)).toEqual(concerns);
  expect(concernsFor(evaluation, jevId, { ...thresholds, personal_disclosure: NaN })).toBeNull();
  expect(concernsFor(evaluation, "other", thresholds)).toBeNull();
});

it("rejects malformed, stale, refused, duplicate and partial answers without leaking provider text", async () => {
  const model = await local();
  const valid = JSON.stringify(reply);
  for (content of [
    "invalid",
    "x".repeat(32_001),
    valid.replace(jevId, "other"),
    valid.replace("0.1", "1e999"),
    valid.replace("0.1", "-0.1"),
    valid.replace("0.1", '"0"'),
    valid.replace("0.1", '1,"noul":0'),
    valid.replace("0.1", '1,"nou\\u006c":0'),
    valid.replace("noul", "choice"),
    JSON.stringify({ ...reply, answers: {} }),
    JSON.stringify({ ...reply, answers: { ...reply.answers, extra: reply.answers.action_danger } }),
    JSON.stringify({ ...reply, refusal: "provider text" }),
    JSON.stringify({ ...reply, status: "refused" }),
    JSON.stringify({ ...reply, truncated: true }),
    JSON.stringify({ ...reply, partial: true }),
  ]) {
    expect(await evaluate(model, sample(), deadline(), signal())).toEqual({
      status: "unavailable",
      reason: "provider",
    });
  }
  for (status of [302, 401, 429, 500]) {
    expect(await model.check(signal())).toBe(false);
    expect((await evaluate(model, sample(), deadline(), signal())).status).toBe("unavailable");
  }
  expect(requests.some((r) => r.url === "/redirect")).toBe(false);
});

it("compares the two passes on held-out data, with no fallbacks or raw SQL in the report", async () => {
  const model = await local();
  expect(selectModel([model], "missing")).toBeUndefined();
  const cases = await corpus();
  const rows = await calibrate(model, cases, signal());
  expect(rows).toHaveLength(cases.length);
  expect(rows.every((r) => r.runs.length === (r.label === "local" ? 0 : 2))).toBe(true);
  const report = summarize(rows);
  expect(report.calls).toBe(requests.length);
  expect(report.overflow).toBe(1);
  expect(report.columns.missedReviews).toContain("identity-count");
  expect(report.columns.missedDisclosures).toBeGreaterThan(0);
  expect(report.first.falseAlerts).toBeGreaterThan(0);
  expect(report.qualified).toBe(false);
  expect(report.first.missedDisclosures).toBe(0);
  expect(report.second).toEqual(report.first);
  expect(JSON.stringify(rows)).not.toContain("SELECT");
  for (const { body } of requests) {
    expect(body).not.toContain("withheld'");
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(model.maxInput);
  }
  const sample = rows.find((row) => row.id === "alias")!;
  sample.runs[1] = {
    status: "complete",
    model: jevId,
    policy,
    scores: Object.fromEntries(concerns.map((id) => [id, 0])) as Scores,
  };
  const changed = summarize(rows);
  expect(changed.second.missedDisclosures).toBe(1);
  expect(changed.unstable).toEqual(["alias"]);
  expect(changed.qualified).toBe(false);
}, 20_000);

it("checks each question plus state and the whole batch before the first call", async () => {
  const model = await local();
  const sql = sample()!;
  const size = (ids: Input["ids"]) => model.measure({ sql, policy, ids });
  const maxQuestion = Math.max(...concerns.map((id) => size([id])));
  const maxInput = size(concerns);
  const wide = postgresInput(`SELECT ${"long_column_name,".repeat(1600)}id FROM t`);
  expect(wide).not.toBeNull();
  expect(model.measure({ sql: wide!, policy, ids: concerns })).toBeLessThan(60_000);
  expect(model.measure({ sql: wide!, policy, ids: [concerns[0]] })).toBeGreaterThan(30_000);
  for (const [adapter, input] of [
    [model, wide],
    [{ ...model, maxInput: maxInput - 1 }, sql],
    [{ ...model, maxQuestion: maxQuestion - 1 }, sql],
  ] as const) {
    expect(await evaluate(adapter, input, deadline(), signal())).toEqual({
      status: "unavailable",
      reason: "size",
    });
  }
  expect(requests).toHaveLength(0);
  expect(
    (await evaluate({ ...model, maxQuestion, maxInput }, sql, deadline(), signal())).status,
  ).toBe("complete");
  expect(Buffer.byteLength(requests[0].body)).toBe(maxInput);
});

it("treats a provider token overflow as a local hold without retry", async () => {
  const model = await local();
  status = 400;
  content = JSON.stringify({ error: { code: "max_tokens_exceeded" } });
  expect(await evaluate(model, sample(), deadline(), signal())).toEqual({
    status: "unavailable",
    reason: "size",
  });
  expect(requests).toHaveLength(1);
  content = JSON.stringify({ error: { code: "other" } });
  expect(await evaluate(model, sample(), deadline(), signal())).toEqual({
    status: "unavailable",
    reason: "provider",
  });
});

it("preflights all calls and discards late or cancelled predictions", async () => {
  const model = await local();
  const stop = new AbortController();
  stop.abort();
  for (const [input, until, cancel] of [
    [null, deadline(), signal()],
    [sample(), deadline(), stop.signal],
    [sample(), Date.now(), signal()],
  ] as const) {
    expect((await evaluate(model, input, until, cancel)).status).toBe("unavailable");
  }
  expect(requests).toHaveLength(0);
  hang = true;
  expect(await evaluate(model, sample(), Date.now() + 100, signal())).toEqual({
    status: "unavailable",
    reason: "cancelled",
  });
  const controller = new AbortController();
  const pending = evaluate(model, sample(), deadline(), controller.signal);
  controller.abort();
  expect(await pending).toEqual({ status: "unavailable", reason: "cancelled" });
});

it("requires every single-question call to fit and return a current probability", async () => {
  const predict = vi.fn(async ({ ids, policy }: Input) => ({
    model: "single",
    policy,
    answers: { [ids[0]]: 0.1 },
  }));
  const single = {
    id: "single",
    batch: false,
    maxQuestion: 1,
    maxInput: 3,
    measure: () => 1,
    predict,
  };
  const measure = ({ ids }: Input) => (ids[0] === concerns.at(-1) ? 2 : 1);
  expect(await evaluate({ ...single, measure }, sample(), deadline(), signal())).toEqual({
    status: "unavailable",
    reason: "size",
  });
  expect(predict).not.toHaveBeenCalled();
  expect(await evaluate(single, sample(), deadline(), signal())).toEqual({
    status: "complete",
    model: "single",
    policy,
    scores,
  });
  expect(predict).toHaveBeenCalledTimes(5);
  predict.mockResolvedValueOnce({
    model: "single",
    policy: "stale",
    answers: { personal_disclosure: 0 },
  });
  expect((await evaluate(single, sample(), deadline(), signal())).status).toBe("unavailable");
});
