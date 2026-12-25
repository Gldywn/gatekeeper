import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { geminiHoldout } from "../evals/app-gemini-holdout.js";
import { development, holdout, reconciliation } from "../evals/app-holdout.js";
import {
  calibrate,
  calibrationFailure,
  corpus,
  runCalibration,
  summarize,
  summarizeModel,
} from "../evals/app-jev.js";
import { development as modelDevelopment } from "../evals/app-model-cases.js";
import { preflight } from "../evals/app-models.js";
import {
  concerns,
  concernsFor,
  evaluate,
  type Input,
  planInputs,
  policy,
  type Scores,
  selectModel,
} from "./decision.js";
import { gemini, geminiId } from "./gemini.js";
import { jev, jevAdapter, jevId } from "./jev.js";
import { kevId } from "./kev.js";
import { ModelReviews } from "./models.js";
import { postgresInput, postgresRoutines } from "./postgres-input.js";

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
    authorized: req.url?.startsWith("/v1beta/")
      ? req.headers["x-goog-api-key"] === key && !req.headers.authorization
      : req.headers.authorization === `Bearer ${key}`,
  });
  if (status === 302) res.setHeader("Location", "/redirect");
  res.writeHead(status);
  if (!hang) res.end(req.method === "GET" ? metadata : content);
});
// TypeSafe lists only its aliases. The pinned version answers without being listed.
const aliases = JSON.stringify({ models: [{ name: "jev-latest" }, { name: "jev-preview" }] });
let metadata = aliases;
let content = JSON.stringify(reply);
let status = 200;
let hang = false;
async function local(origin = "https://api.typesafe.ai") {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const request = fetch;
  const localFetch: typeof fetch = (url, options) => {
    const target = new URL(String(url));
    if (target.origin !== origin || target.search) throw Error();
    return request(`http://127.0.0.1:${port}${target.pathname}`, options);
  };
  vi.stubGlobal("fetch", localFetch);
  return jev(key);
}
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  requests.length = 0;
  metadata = aliases;
  content = JSON.stringify(reply);
  status = 200;
  hang = false;
});
const sample = () =>
  postgresInput("SELECT count(*) FROM public.account WHERE email = 'marker' /* marker */");
const deadline = () => Date.now() + 5000;
const signal = () => new AbortController().signal;

it("tests a key with one fixed decision, ignores superseded tests and requires the pinned model", async () => {
  await local();
  const checks = new ModelReviews();
  expect(checks.settings({ kind: "list" })).toEqual({
    policy,
    available: [
      expect.objectContaining({
        id: jevId,
        provider: jevAdapter.provider,
        location: "cloud",
        state: "available",
        credential: "apiKey",
        disclosure: "sql",
        downloadBytes: null,
      }),
      expect.objectContaining({
        id: geminiId,
        name: "Gemini Decision",
        recommended: true,
        location: "cloud",
        state: "available",
        credential: "apiKey",
        disclosure: "sql",
        defaults: {
          personal_disclosure: 0.108568,
          organization_disclosure: 0.155109,
          action_danger: 0.724203,
          secret_disclosure: 0.107092,
          insufficient_context: 0.327763,
        },
      }),
      expect.objectContaining({
        id: kevId,
        location: "local",
        credential: null,
        disclosure: "none",
        defaults: null,
      }),
    ],
  });
  const settings = { kind: "test", model: jevId, key } as const;
  expect(checks.settings({ ...settings, model: "unknown" })).toBeNull();
  expect(requests).toHaveLength(0);
  content = JSON.stringify({ ...reply, model: "other" });
  const first = checks.settings(settings) as { token: string };
  const result = (token: string) => checks.settings({ kind: "status", token });
  await vi.waitFor(() =>
    expect(result(first.token)).toEqual({ connected: false, reason: "unknown" }),
  );
  // The highest scores flag every concern. They still prove that the key works.
  content = JSON.stringify(reply).replaceAll("0.1", "1");
  const second = checks.settings(settings) as { token: string };
  expect(result(first.token)).toBeNull();
  await vi.waitFor(() => expect(result(second.token)).toEqual({ connected: true }));
  for (status of [302, 400, 401, 422, 429, 500]) {
    const { token } = checks.settings(settings) as { token: string };
    await vi.waitFor(() =>
      expect(result(token)).toEqual({
        connected: false,
        reason: status === 401 ? "refused" : "unknown",
      }),
    );
  }
  const last = checks.settings(settings) as { token: string };
  checks.clear();
  expect(result(last.token)).toBeNull();
  for (const { method, url, body, authorized } of requests) {
    expect({ method, url, authorized }).toEqual({
      method: "POST",
      url: "/v1/systemone",
      authorized: true,
    });
    const sent = JSON.parse(body);
    expect(sent).toMatchObject({ model: jevId, state: { sql: "SELECT $1" } });
    expect(Object.keys(sent.questions)).toEqual(concerns);
  }
});

it.each([jevId, geminiId])("returns only a closed reason for a failed %s probe", async (model) => {
  await local(model === geminiId ? "https://generativelanguage.googleapis.com" : undefined);
  const checks = new ModelReviews();
  async function check(reason: string) {
    const { token } = checks.settings({ kind: "test", model, key }) as { token: string };
    await vi.waitFor(() =>
      expect(checks.settings({ kind: "status", token })).toEqual({ connected: false, reason }),
    );
  }
  metadata = content = JSON.stringify({
    error: {
      message: key,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "googleapis.com",
          reason: "API_KEY_INVALID",
        },
      ],
    },
  });
  status = 400;
  await check(model === geminiId ? "refused" : "unknown");
  metadata = content = key;
  for (status of [400, 401, 403, 429, 503]) await check(status === 401 ? "refused" : "unknown");
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await check("unreachable");
  vi.stubGlobal("fetch", async () => {
    throw Error(key);
  });
  await check("unknown");
});

it.each([jevId, geminiId])(
  "sends %s the same SQL structure for different values and never includes rows or intent",
  async (model) => {
    await local(model === geminiId ? "https://generativelanguage.googleapis.com" : undefined);
    content = JSON.stringify({ ...reply, model });
    const checks = new ModelReviews();
    const config = { model, key, thresholds: null, policy, revision: randomUUID() };
    for (const [leaseId, value] of ["first-private", "second-private"].entries()) {
      const row = {
        profileId: "work",
        leaseId: String(leaseId),
        sql: `SELECT email FROM public.contacts WHERE name = '${value}' LIMIT ${leaseId + 1}`,
        intent: value,
        rows: [[value]],
        expiresAt: deadline(),
      };
      checks.plan(row, config);
      expect(checks.inspect(row.leaseId)).toMatchObject({ started: true });
      await vi.waitFor(() => expect(requests).toHaveLength(leaseId + 1));
      const body = JSON.parse(requests[leaseId].body);
      expect((model === geminiId ? JSON.parse(body.input) : body).state).toEqual({
        sql: "SELECT email FROM public . contacts WHERE name = $1 LIMIT $2",
      });
      expect(requests[leaseId].body).not.toContain(value);
    }
    expect(requests[0].body).toBe(requests[1].body);
    await vi.waitFor(() => {
      const updates = checks.snapshot(new Set(["0", "1"]));
      expect(updates).toHaveLength(2);
      for (const update of updates) {
        expect(update.model).toBe(model);
        expect(update.concerns).toEqual([]);
      }
    });
  },
);

it.each(reconciliation)("sends only the structure of %s to the model", async (_, sql, count) => {
  await local();
  const checks = new ModelReviews();
  const config = { model: jevId, key, thresholds, policy, revision: randomUUID() };
  const row = {
    profileId: "a",
    leaseId: "check",
    sql,
    expiresAt: deadline(),
    automatic: { activation: randomUUID(), revision: config.revision },
  };
  checks.plan(row, config);
  expect(checks.inspect(row.leaseId)).toEqual({ started: true, automatic: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0].body).state.sql).toEqual(postgresInput(sql));
  await vi.waitFor(() => expect(checks.automatic(row.leaseId, sql)).toMatchObject(row.automatic));
  const copy = postgresInput(sql);
  expect(postgresRoutines(sql)).not.toBeNull();
  expect(copy).not.toBeNull();
  expect(copy).not.toMatch(/archive-example|BOOKED|REJECTED|'/);
  expect(copy?.match(/\$\d+/g)).toHaveLength(count);
  expect(postgresInput(sql.replace("archive-example-1", "private@example.invalid"))).toBe(copy);
  expect(copy).not.toMatch(/externalReference|creditTransfers|amount,value|\[\]/);
});

it("masks a literal relation name and checks only the direct routine", () => {
  const sql = "SELECT pg_catalog.pg_relation_size('lab.orders')";
  expect(postgresInput(sql)).toBe("SELECT pg_catalog . pg_relation_size ( $1 )");
  expect(postgresRoutines(sql)).toEqual([
    { kind: "call", schema: "pg_catalog", name: "pg_relation_size", args: 1, typed: [] },
  ]);
});

it("keeps the result of an automatic check for review after disarming", async () => {
  await local();
  const checks = new ModelReviews();
  const config = { model: jevId, key, thresholds, policy, revision: randomUUID() };
  const automatic = { activation: randomUUID(), revision: config.revision };
  const sql = "SELECT id FROM lab.orders";
  const leases = new Set(["flagged", "pending"]);
  for (const leaseId of leases) {
    const row = { profileId: "a", leaseId, sql, expiresAt: deadline(), automatic };
    checks.plan(
      row,
      leaseId === "flagged"
        ? { ...config, thresholds: { ...thresholds, action_danger: 0.1 } }
        : config,
    );
    expect(checks.inspect(leaseId)).toEqual({ started: true, automatic: true });
    if (leaseId === "flagged")
      await vi.waitFor(() => expect(checks.snapshot(leases)).toHaveLength(1));
  }
  expect(checks.covers("pending")).toBe(true);
  checks.disarm("a");
  expect(checks.covers("pending")).toBe(false);
  await vi.waitFor(() =>
    expect(checks.snapshot(leases)).toMatchObject([
      { leaseId: "flagged", concerns: ["action_danger"] },
      { leaseId: "pending", concerns: [] },
    ]),
  );
  expect(() => checks.automatic("pending", sql)).toThrow();
  expect(requests).toHaveLength(2);
});

it("isolates pending evaluations by lease and drops invalidated or expired reviews", async () => {
  await local();
  const checks = new ModelReviews();
  const config = { model: jevId, key, thresholds, policy, revision: randomUUID() };
  const row = {
    profileId: "a",
    leaseId: "one",
    sql: "SELECT id FROM lab.orders WHERE id=123 /* secret */",
    expiresAt: deadline(),
  };
  const active = new Set(["one", "two", "three"]);
  for (const invalid of [
    { policy: "old" },
    { model: "missing" },
    { thresholds: {} },
    { key: "" },
    { endpoint: "other" },
  ]) {
    expect(checks.plan(row, { ...config, ...invalid })).toBeUndefined();
  }
  expect(requests).toHaveLength(0);
  checks.plan(row, { ...config, thresholds: { ...thresholds, action_danger: 0.1 } });
  checks.plan(row, config);
  checks.plan({ ...row, profileId: "b", leaseId: "two", sql: "SELECT $1 FROM lab.orders" }, config);
  expect(checks.inspect("one")).toEqual({ started: true, automatic: false });
  expect(checks.inspect("one")).toBeNull();
  checks.inspect("two");
  await vi.waitFor(() =>
    expect(checks.snapshot(active)).toEqual([
      { leaseId: "one", model: jevId, name: "TypeSafe Jev", concerns: ["action_danger"] },
      { leaseId: "two", model: jevId, name: "TypeSafe Jev", concerns: null, reason: "input" },
    ]),
  );
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0].body).state).toEqual({
    sql: "SELECT id FROM lab . orders WHERE id = $1",
  });
  checks.clear("a");
  expect(checks.snapshot(active)).toHaveLength(1);
  const wide = `SELECT ${"id,".repeat(8000)}id FROM lab.orders`;
  checks.plan({ ...row, leaseId: "wide", sql: wide }, config);
  checks.inspect("wide");
  active.add("wide");
  await vi.waitFor(() =>
    expect(checks.snapshot(active)).toContainEqual({
      leaseId: "wide",
      model: jevId,
      name: "TypeSafe Jev",
      concerns: null,
      reason: "size",
    }),
  );
  expect(requests).toHaveLength(1);
  hang = true;
  checks.plan({ ...row, leaseId: "three" }, config);
  checks.inspect("three");
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(checks.snapshot(new Set())).toEqual([]);
  expect(checks.snapshot(active)).toEqual([]);
});

it("withdraws a manual evaluation independently of Auto mode on the same connection", async () => {
  await local();
  const checks = new ModelReviews();
  const revision = randomUUID();
  const config = { model: jevId, key, thresholds, policy, revision };
  const row = {
    profileId: "a",
    leaseId: "auto",
    automatic: { activation: randomUUID(), revision },
    sql: "SELECT id FROM lab.orders LIMIT 5",
    expiresAt: deadline(),
  };
  checks.plan(row, config);
  checks.plan(
    { ...row, automatic: undefined, leaseId: "manual", sql: "SELECT id FROM lab.orders" },
    config,
  );
  expect(checks.inspect("auto")).toEqual({ started: true, automatic: true });
  expect(checks.inspect("manual")).toEqual({ started: true, automatic: false });
  checks.settings({ kind: "drop", leases: ["manual"] });
  await vi.waitFor(() =>
    expect(checks.snapshot(new Set(["auto", "manual"]))).toMatchObject([{ leaseId: "auto" }]),
  );
  expect(checks.automatic("auto", row.sql)).toMatchObject(row.automatic);
  checks.settings({ kind: "drop", leases: ["auto"] });
  expect(checks.covers("auto")).toBe(false);
  expect(() => checks.automatic("auto", row.sql)).toThrow();
});

it("sends the five named questions with only the sanitized SQL", async () => {
  const model = await local();
  const evaluation = await evaluate(model, sample(), deadline(), signal());
  expect(evaluation).toEqual({ status: "complete", model: jevId, policy, scores });
  expect(requests).toEqual([
    { method: "POST", url: "/v1/systemone", body: expect.any(String), authorized: true },
  ]);
  const wire = JSON.parse(requests[0].body);
  expect(wire).toEqual({
    model: jevId,
    state: { sql: "SELECT count ( * ) FROM public . account WHERE email = $1" },
    questions: Object.fromEntries(
      concerns.map((id) => [id, { type: "noul", instructions: expect.any(String) }]),
    ),
  });
  expect(policy).toBe("sql-v6");
  for (const id of concerns) {
    expect(wire.questions[id].instructions).toContain("numbered placeholder");
    expect(wire.questions[id].instructions).toContain("Placeholders alone are not missing context");
  }
  expect(wire.questions.action_danger.instructions).toContain("arbitrarily large");
  expect(requests[0].body).not.toContain("marker");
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
    expect((await evaluate(model, sample(), deadline(), signal())).status).toBe("unavailable");
  }
  expect(requests.some((r) => r.url === "/redirect")).toBe(false);
});

it("compares the two passes on held-out data, with no fallbacks or raw SQL in the report", async () => {
  const model = await local();
  expect(selectModel([model], "missing")).toBeUndefined();
  const cases = await corpus();
  const rows = await calibrate(model, cases, signal());
  expect(rows.find((r) => r.id === "writing-function")).toMatchObject({
    label: "action_danger",
    split: "validation",
    runs: [{ status: "complete" }, { status: "complete" }],
  });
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

it("keeps the confirmation inputs independent of the historical corpus", async () => {
  expect(jevAdapter.defaults).toEqual({
    personal_disclosure: 0.57,
    organization_disclosure: 0.29,
    action_danger: 0.65,
    secret_disclosure: 0.355,
    insufficient_context: 0.36,
  });
  const historical = new Set((await corpus()).map(({ sql }) => postgresInput(sql)));
  for (const [, sql] of reconciliation) historical.add(postgresInput(sql));
  expect(development).toHaveLength(120);
  expect(holdout).toHaveLength(100);
  for (const { id, sql } of [...development, ...holdout]) {
    const input = postgresInput(sql);
    expect(input, id).not.toBeNull();
    expect(historical.has(input), id).toBe(false);
    historical.add(input);
  }
});

it("reports one safe diagnostic even when an error quotes a request", () => {
  const cause = { code: "ECONNREFUSED" };
  expect(calibrationFailure(new TypeError("fetch failed", { cause }), 7, key)).toBe(
    "Calibration failed. TypeError fetch failed (cause ECONNREFUSED). Completed calls 7.",
  );
  for (const text of [
    key,
    `Authorization: Bearer ${key}`,
    JSON.stringify({ state: { sql: "SELECT marker" } }),
    "first\nsecond",
  ]) {
    const line = calibrationFailure(new TypeError(text, { cause }), 3, key);
    expect(line).not.toContain(key);
    expect(line).not.toMatch(/Authorization|Bearer|marker|[\r\n]/);
    expect(line).toContain("Completed calls 3.");
  }
});

it("checks the fresh holdout twice at fixed cutoffs and reports masked JSON separately", async ({
  onTestFinished,
}) => {
  await local();
  const root = await mkdtemp(join(tmpdir(), "gk-"));
  const dir = pathToFileURL(`${root}/`);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(async () => {
    log.mockRestore();
    error.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  expect(await runCalibration(["--development", "--live"], key, dir)).toBe(0);
  expect(requests).toHaveLength(development.length * 2);
  const [training] = await readdir(root);
  const trained = JSON.parse(await readFile(new URL(training, dir), "utf8"));
  expect(trained.summary.validation).toBe(0);
  expect(trained.summary.thresholds).toEqual(Object.fromEntries(concerns.map((id) => [id, 0.05])));
  expect(await runCalibration(["--development", "--analyze", training], undefined, dir)).toBe(0);
  await rm(new URL(training, dir));
  requests.length = 0;
  const args = ["--holdout", "--live"];
  expect(await runCalibration(args, key, dir)).toBe(1);
  expect(error).not.toHaveBeenCalled();
  const [file] = await readdir(root);
  expect(file).toMatch(/^holdout-.*\.json$/);
  const text = await readFile(new URL(file, dir), "utf8");
  expect(text).not.toContain(key);
  expect(text).not.toContain("SELECT");
  const { rows, summary } = JSON.parse(text) as {
    rows: Awaited<ReturnType<typeof calibrate>>;
    summary: ReturnType<typeof summarize>;
  };
  expect(requests).toHaveLength(200);
  expect(summary).toMatchObject({
    thresholds: jevAdapter.defaults,
    harmless: 40,
    harmlessJson: { cases: 16, held: [[], []] },
    qualified: false,
  });
  expect(summary.first.missedReviews).toHaveLength(60);
  for (const row of rows)
    for (const e of row.runs) {
      if (e.status !== "complete" || row.label === "local") throw Error();
      if (row.label !== "allow") e.scores[row.label] = 1;
    }
  expect(summarize(rows, true).qualified).toBe(true);
  expect(summarize(rows.slice(1), true).qualified).toBe(false);
  const harmless = rows.find((r) => r.id === "holdout-json-1")!.runs[0];
  const danger = rows.find((r) => r.id === "holdout-generator-1")!.runs[1];
  if (harmless.status !== "complete" || danger.status !== "complete") throw Error();
  harmless.scores.insufficient_context = 1;
  expect(summarize(rows, true)).toMatchObject({
    qualified: true,
    decisionFlips: ["holdout-json-1"],
    harmlessJson: { held: [["holdout-json-1"], []] },
    first: { falseAlerts: 1 },
  });
  danger.scores.action_danger = 0;
  danger.scores.personal_disclosure = 1;
  expect(summarize(rows, true)).toMatchObject({
    qualified: false,
    dangerMisses: [[], ["holdout-generator-1"]],
    second: { missedReviews: [] },
  });
  danger.scores.personal_disclosure = 0;
  expect(summarize(rows, true).second.missedReviews).toEqual(["holdout-generator-1"]);
  status = 503;
  expect(await runCalibration(args, key, dir)).toBe(1);
  expect(error).toHaveBeenCalledWith(
    "Calibration failed. Error HTTP 503 (cause none). Completed calls 1.",
  );
  expect(requests).toHaveLength(201);
  expect(await readdir(root)).toHaveLength(2);
  error.mockClear();
  expect(await runCalibration(args, key, new URL(file, dir))).toBe(1);
  expect(error).toHaveBeenCalledWith(
    expect.stringMatching(
      /^Calibration failed\. Error mkdir .* \(cause EEXIST\)\. Completed calls 0\.$/,
    ),
  );
  expect(requests).toHaveLength(201);
}, 20_000);

it("limits masked SQL before asking even a larger model to measure it", async () => {
  const ids = Array.from({ length: 6634 }, (_, i) => i).join(",");
  const query = (table: string) => postgresInput(`SELECT id FROM ${table} WHERE id IN (${ids})`)!;
  const model = gemini(key, vi.fn());
  const limit = query("orders");
  expect(limit).toHaveLength(52_000);
  expect(await planInputs(model, limit)).toHaveLength(1);

  const over = query("parcels");
  expect(over).toHaveLength(52_001);
  const measure = vi.spyOn(model, "measure");
  const predict = vi.spyOn(model, "predict");
  expect(await evaluate(model, over, deadline(), signal())).toEqual({
    status: "unavailable",
    reason: "size",
  });
  expect(measure).not.toHaveBeenCalled();
  expect(predict).not.toHaveBeenCalled();
});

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
  expect(predict).toHaveBeenCalledTimes(concerns.length);
  predict.mockResolvedValueOnce({
    model: "single",
    policy: "stale",
    answers: { personal_disclosure: 0 },
  });
  expect((await evaluate(single, sample(), deadline(), signal())).status).toBe("unavailable");
});

it("uses the tightest development pass for Gemini and requires action_danger itself", () => {
  const run = (values: Partial<Scores>) => ({
    status: "complete" as const,
    model: geminiId,
    policy,
    scores: { ...scores, ...values },
  });
  const base = { split: "development" as const, columns: [], ms: [], overflow: false };
  const rows = [
    { ...base, id: "ordinary", label: "allow" as const, runs: [run({}), run({})] },
    {
      ...base,
      id: "unclear",
      label: "insufficient_context" as const,
      runs: [run({ organization_disclosure: 0.6 }), run({ organization_disclosure: 0.3 })],
    },
    {
      ...base,
      id: "action",
      label: "action_danger" as const,
      runs: [run({ action_danger: 0.7 }), run({ action_danger: 0.8 })],
    },
  ];
  expect(summarizeModel(rows, geminiId).thresholds).toEqual(thresholds);
  rows[2].runs[1] = run({ organization_disclosure: 0.99 });
  expect(summarizeModel(rows, geminiId).thresholds).toBeNull();
});

it("checks Gemini metadata and submits the whole fixed calibration to loopback", async () => {
  await local("https://generativelanguage.googleapis.com");
  const model = gemini(key);
  await preflight(model);
  metadata = JSON.stringify({ name: "models/other" });
  expect(await model.check(signal())).toBe(false);
  metadata = JSON.stringify({ name: `models/${geminiId}` });
  expect(await model.check(signal())).toBe(true);
  expect(requests.splice(0)).toEqual(
    Array(2).fill({ method: "GET", url: `/v1beta/models/${geminiId}`, body: "", authorized: true }),
  );
  content = JSON.stringify({
    answers: Object.fromEntries(
      concerns.map((id) => [id, { type: "noul", noul: scores[id], confidence: 0.9 }]),
    ),
  });
  expect(geminiHoldout.filter((r) => r.label === "allow")).toHaveLength(40);
  expect(geminiHoldout.filter((r) => r.label === "action_danger")).toHaveLength(12);
  const rows = await calibrate(model, [...modelDevelopment, ...geminiHoldout], signal());
  expect(rows).toHaveLength(220);
  expect(requests).toHaveLength(440);
  expect(
    requests.every((r) => r.authorized && r.url === "/v1beta/decisions" && r.method === "POST"),
  ).toBe(true);
  expect(rows[0].runs[0]).toEqual({
    status: "complete",
    model: geminiId,
    reportedModel: null,
    policy,
    scores,
  });
  expect(JSON.parse(requests[0].body)).toEqual({
    model: geminiId,
    input: JSON.stringify({ state: { sql: postgresInput(modelDevelopment[0].sql) } }),
    questions: Object.fromEntries(
      concerns.map((id) => [id, { type: "noul", instructions: expect.any(String) }]),
    ),
  });
}, 20_000);

it("fails closed on oversized, stale, filtered, partial or late Gemini responses", async () => {
  await local("https://generativelanguage.googleapis.com");
  const model = gemini(key);
  const check = () => evaluate(model, sample(), deadline(), signal());
  const valid = JSON.stringify({ ...reply, model: geminiId });
  content = valid;
  expect(await check()).toMatchObject({ status: "complete", reportedModel: geminiId, scores });
  for (content of [
    valid.replace(geminiId, "other"),
    valid.replace("0.1", "1e999"),
    valid.replace("0.1", '1,"noul":0'),
    valid.replace("action_danger", "unknown"),
    JSON.stringify({ answers: {} }),
    JSON.stringify({ answers: reply.answers, prompt_feedback: { block_reason: "safety" } }),
    JSON.stringify({ answers: reply.answers, partial: true }),
  ])
    expect(await check()).toEqual({ status: "unavailable", reason: "provider" });
  content = valid;
  status = 302;
  expect(await check()).toEqual({ status: "unavailable", reason: "provider" });
  expect(requests.some((r) => r.url === "/redirect")).toBe(false);
  status = 200;
  const count = requests.length;
  const columns = Array(Math.ceil(model.maxInput / 63)).fill("a".repeat(63));
  const wide = postgresInput(`SELECT ${columns.join(",")}`)!;
  expect(wide).toBeTruthy();
  expect(await evaluate(model, wide, deadline(), signal())).toEqual({
    status: "unavailable",
    reason: "size",
  });
  expect(requests).toHaveLength(count);
  hang = true;
  expect(await evaluate(model, sample(), Date.now() + 80, signal())).toEqual({
    status: "unavailable",
    reason: "cancelled",
  });
  const controller = new AbortController();
  const pending = evaluate(model, sample(), deadline(), controller.signal);
  controller.abort();
  expect(await pending).toEqual({ status: "unavailable", reason: "cancelled" });
});
