import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import text from "./data-v4.json" with { type: "json" };
import {
  concerns,
  concernsFor,
  evaluate,
  type Input,
  planInputs,
  policy,
  type Scores,
} from "./decision.js";
import { gemini, geminiId } from "./gemini.js";
import { jev, jevAdapter, jevId } from "./jev.js";
import { kev, kevId } from "./kev.js";
import type { DataProperty } from "./marks.js";
import { type Exempt, ModelReviews, narrow } from "./models.js";
import { postgresInput, postgresRemainder, postgresRoutines } from "./postgres-input.js";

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
const renamed = () =>
  postgresInput("WITH q AS (SELECT salary AS n FROM payroll WHERE id = 42) SELECT n FROM q")!;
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
        defaults: { identity: 0.245, money: 0.555, company: 0.315, secret: 0.085, unknown: 0.425 },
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
          identity: 0.294,
          money: 0.178,
          company: 0.081,
          secret: 0.025,
          unknown: 0.281,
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
    const config = { model, key, thresholds, policy, revision: randomUUID() };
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

it("masks a literal relation name and checks only the direct routine", () => {
  const sql = "SELECT pg_catalog.pg_relation_size('lab.orders')";
  expect(postgresInput(sql)).toBe("SELECT pg_catalog . pg_relation_size ( $1 )");
  expect(postgresRoutines(sql)).toEqual([
    {
      kind: "call",
      schema: "pg_catalog",
      name: "pg_relation_size",
      args: 1,
      typed: [],
      hidden: true,
    },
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
      leaseId === "flagged" ? { ...config, thresholds: { ...thresholds, money: 0.1 } } : config,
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
      { leaseId: "flagged", concerns: ["money"] },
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
  checks.plan(row, { ...config, thresholds: { ...thresholds, money: 0.1 } });
  checks.plan(row, config);
  checks.plan({ ...row, profileId: "b", leaseId: "two", sql: "SELECT $1 FROM lab.orders" }, config);
  expect(checks.inspect("one")).toEqual({ started: true, automatic: false });
  expect(checks.inspect("one")).toBeNull();
  checks.inspect("two");
  await vi.waitFor(() =>
    expect(checks.snapshot(active)).toEqual([
      { leaseId: "one", model: jevId, name: "TypeSafe Jev", concerns: ["money"] },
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
  expect(policy).toBe("sql-v8");
  expect(requests[0].body).not.toContain("marker");
  expect(concernsFor(evaluation, jevId, thresholds)).toEqual([]);
  expect(concernsFor(evaluation, jevId, scores)).toEqual(concerns);
  expect(concernsFor(evaluation, jevId, { ...thresholds, identity: NaN })).toBeNull();
  expect(concernsFor(evaluation, "other", thresholds)).toBeNull();
});

it.each([gemini, jev])("matches both measured request bodies byte for byte", async (connect) => {
  const digest = createHash("sha256").update(JSON.stringify(text)).digest("hex");
  expect(digest).toBe("8ff14c9b2f3803ce0bd3b21ea42719c0559cd1ad355a65e770a263a0cf2274eb");
  const ids = ["identity", "money", "company", "secret", "unknown"] as const;
  const questions = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        type: "noul",
        instructions: `${text.guidance} ${text[id]}`,
      },
    ]),
  );
  const model = connect === gemini ? "gemini-decision-2" : "jev-1.16.0";
  const bodies: unknown[] = [];
  const adapter = connect(key, async (_url, options) => {
    bodies.push(options?.body);
    return Response.json({ ...reply, model });
  });
  expect((await evaluate(adapter, renamed(), deadline(), signal())).status).toBe("complete");
  expect(bodies).toEqual(
    [
      "WITH q AS ( SELECT salary AS n FROM payroll WHERE id = $1 ) SELECT n FROM q",
      "SELECT salary FROM payroll",
    ].map((sql) => {
      const state = { sql };
      return JSON.stringify(
        connect === gemini
          ? { model, input: JSON.stringify({ state }), questions }
          : { model, state, questions },
      );
    }),
  );
});

it("checks both budgets before sending either read", async () => {
  const model = jev(key, vi.fn());
  const predict = vi.spyOn(model, "predict");
  for (const batch of [false, true]) {
    const measure = ({ sql, ids }: Input) =>
      sql === "SELECT salary FROM payroll" && ids.length > 1 === batch ? 61_000 : 1;
    expect(await evaluate({ ...model, measure }, renamed(), deadline(), signal())).toEqual({
      status: "unavailable",
      reason: "size",
    });
  }
  expect(predict).not.toHaveBeenCalled();
});

it("starts both checks together and keeps the larger answer per question", async () => {
  const calls: AbortSignal[] = [];
  const model = jev(key, async (_, options) => {
    const first = calls.length === 0;
    calls.push(options!.signal!);
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    return Response.json({
      ...reply,
      answers: {
        ...reply.answers,
        [first ? "identity" : "money"]: { type: "noul", noul: 0.9 },
      },
    });
  });
  expect(await evaluate(model, renamed(), deadline(), signal())).toMatchObject({
    status: "complete",
    scores: { ...scores, identity: 0.9, money: 0.9 },
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toBe(calls[1]);
});

it.each(["refuse", "late", "abort", "partial"])(
  "never uses a single result if the other check fails (%s)",
  async (failure) => {
    const stop = new AbortController();
    const calls: AbortSignal[] = [];
    const model = jev(key, async (_, options) => {
      calls.push(options!.signal!);
      if (calls.length === 1 && failure !== "refuse") return Response.json(reply);
      if (calls.length === 2) {
        if (failure === "refuse") return Response.json({ ...reply, refused: true });
        if (failure === "partial") return Response.json({ ...reply, answers: {} });
        if (failure === "abort") stop.abort();
      }
      return new Promise<Response>(() => {});
    });
    const result = await evaluate(model, renamed(), Date.now() + 250, stop.signal);
    expect(result).toEqual({
      status: "unavailable",
      reason: failure === "late" || failure === "abort" ? "cancelled" : "provider",
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((s) => s.aborted)).toBe(true);
  },
);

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
    JSON.stringify({ ...reply, answers: { ...reply.answers, extra: reply.answers.money } }),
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
    answers: { identity: 0 },
  });
  expect((await evaluate(single, sample(), deadline(), signal())).status).toBe("unavailable");
});

it("checks Gemini metadata and sends a masked read to loopback", async () => {
  await local("https://generativelanguage.googleapis.com");
  const model = gemini(key);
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
  const checked = await evaluate(model, sample(), deadline(), signal());
  expect(requests).toHaveLength(1);
  expect(
    requests.every((r) => r.authorized && r.url === "/v1beta/decisions" && r.method === "POST"),
  ).toBe(true);
  expect(checked).toEqual({
    status: "complete",
    model: geminiId,
    reportedModel: null,
    policy,
    scores,
  });
  expect(JSON.parse(requests[0].body)).toEqual({
    model: geminiId,
    input: JSON.stringify({ state: { sql: sample() } }),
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
    valid.replace("money", "other"),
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

// Every supported model behind a fake transport: no provider and no helper is called.
const providers: Record<string, typeof jev | typeof gemini | undefined> = {
  [jevId]: jev,
  [geminiId]: gemini,
  [kevId]: undefined,
};
type Sent = { sql: string; ids: string[] };
function provider(id: string, answer = (_: string, __: string) => 0.1) {
  const sent: Sent[] = [];
  const answers = ({ sql, ids }: Sent) =>
    Object.fromEntries(ids.map((question) => [question, answer(question, sql)]));
  const connect = providers[id];
  if (connect)
    return {
      sent,
      model: connect(key, async (_url, options) => {
        const body = JSON.parse(String(options?.body));
        const { sql } = (id === geminiId ? JSON.parse(body.input) : body).state;
        const call = { sql, ids: Object.keys(body.questions) };
        sent.push(call);
        return Response.json({
          model: id,
          answers: Object.fromEntries(
            Object.entries(answers(call)).map(([q, noul]) => [q, { type: "noul", noul }]),
          ),
        });
      }),
    };
  const [service, helper] = duplexPair();
  createInterface({ input: helper }).on("line", (line) => {
    const { id: request, score, state, questions } = JSON.parse(line);
    const call = { sql: state.sql, ids: Object.keys(questions) };
    if (score) sent.push(call);
    helper.write(`${JSON.stringify({ id: request, value: score ? answers(call) : 40 })}\n`);
  });
  return { sent, model: kev(service, service) };
}

const company = "client_data" as const;
const person = "personal_data" as const;
const others = (...ids: string[]) => concerns.filter((id) => !ids.includes(id));
// `^` marks a name the driver proved, for the choice given with the case.
function checked(id: string, marked: string, choices: DataProperty[]) {
  const sql = marked.replaceAll("^", "");
  const parts = marked.split("^").slice(0, -1);
  const places = choices.flatMap((property) =>
    parts.map((_, i) => ({ at: parts.slice(0, i + 1).join("").length, property })),
  );
  const fake = provider(id, (question, text) =>
    // A model that flags each word it was told to look for.
    ({ company: /company/, secret: /token/, identity: /email|company/ })[question]?.test(text)
      ? 0.9
      : 0.1,
  );
  const { narrowed, exempt } = narrow(sql, { revision: null, places });
  const result = evaluate(fake.model, postgresInput(sql), deadline(), signal(), narrowed);
  return result.then((evaluation) => ({
    sent: fake.sent,
    exempt,
    evaluation,
    concerns: concernsFor(evaluation, id, thresholds),
  }));
}

const models = Object.keys(providers);
it.each(models)("leaves a settled question out of the only call (%s)", async (id) => {
  const alone = await checked(id, "SELECT ^company_left FROM members", [company]);
  expect(alone.sent).toEqual([{ sql: "SELECT company_left FROM members", ids: others("company") }]);
  // Identity still reads the column. Nobody settled that.
  expect(alone.concerns).toEqual(["identity"]);
  expect(alone.evaluation).toMatchObject({ settled: ["company"] });
  expect(alone.evaluation).not.toHaveProperty("scores.company");
  const both = await checked(id, "SELECT ^company_left FROM members", [company, person]);
  expect(both.sent).toEqual([
    { sql: "SELECT company_left FROM members", ids: ["money", "secret", "unknown"] },
  ]);
  expect(both.concerns).toEqual([]);
});

it.each(models)("still asks about the rest of a mixed read (%s)", async (id) => {
  const secret = await checked(id, "SELECT ^company_left, api_token FROM members", [company]);
  expect(secret.sent).toHaveLength(2);
  expect(secret.sent).toEqual(
    expect.arrayContaining([
      { sql: "SELECT company_left , api_token FROM members", ids: others("company") },
      { sql: "SELECT $1 , api_token FROM members", ids: ["company"] },
    ]),
  );
  expect(secret.concerns).toEqual(["identity", "secret"]);
  const other = await checked(id, "SELECT ^company_left, company_name FROM members", [company]);
  expect(other.sent).toHaveLength(2);
  expect(other.concerns).toEqual(["identity", "company"]);
  // Both simplified texts go out too, each to the questions that read the full one.
  const renamed = await checked(
    id,
    "WITH q AS (SELECT ^company_left AS a, email AS b FROM members) SELECT ^a, b FROM q",
    [company],
  );
  expect(renamed.sent).toHaveLength(4);
  expect(renamed.sent).toEqual(
    expect.arrayContaining([
      { sql: "SELECT company_left , email FROM members", ids: others("company") },
      { sql: "SELECT email FROM members", ids: ["company"] },
    ]),
  );
  expect(renamed.concerns).toEqual(["identity"]);
});

it.each(models)("asks all five questions once without a proven name (%s)", async (id) => {
  const plain = await checked(id, "SELECT company_left, api_token FROM members", [company]);
  expect(plain.sent).toEqual([
    { sql: "SELECT company_left , api_token FROM members", ids: concerns },
  ]);
  expect(plain.exempt).toBeUndefined();
  expect(plain.concerns).toEqual(["identity", "company", "secret"]);
});

it("never reads a missing answer as a settled question", async () => {
  const text = postgresRemainder("SELECT company_left, email FROM members", [7])!;
  const model = jev(key, async () =>
    Response.json({ model: jevId, answers: { company: { type: "noul", noul: 0.1 } } }),
  );
  // The narrowed text gets its answer. The call for the four others does not.
  expect(await evaluate(model, sample(), deadline(), signal(), { company: text })).toEqual({
    status: "unavailable",
    reason: "provider",
  });
  const complete = { status: "complete", model: jevId, policy } as const;
  const { company: _, ...four } = scores;
  const partial = { ...complete, scores: four as Scores };
  expect(concernsFor(partial, jevId, thresholds)).toBeNull();
  expect(concernsFor({ ...partial, settled: ["company"] }, jevId, thresholds)).toEqual([]);
  expect(concernsFor({ ...complete, scores, settled: ["company"] }, jevId, thresholds)).toBeNull();
});

it("keeps the settings a check relied on, and only when a question changed", async () => {
  await local();
  const checks = new ModelReviews();
  const revision = randomUUID();
  const config = { model: jevId, key, thresholds, policy, revision };
  const automatic = { activation: randomUUID(), revision };
  const settings = randomUUID();
  const places = [{ at: 7, property: company }];
  const start = async (leaseId: string, sql: string, exempt?: Exempt) => {
    const { company: _, ...four } = reply.answers;
    content = JSON.stringify(exempt?.places[0].at === 7 ? { ...reply, answers: four } : reply);
    checks.plan({ profileId: "a", leaseId, sql, expiresAt: deadline(), automatic }, config);
    checks.inspect(leaseId, exempt);
    await vi.waitFor(() =>
      expect(checks.snapshot(new Set([leaseId]))).toMatchObject([{ concerns: [] }]),
    );
    return checks.automatic(leaseId, sql);
  };
  const sql = "SELECT company_left FROM members";
  expect(await start("used", sql, { revision: settings, places })).toMatchObject({
    settled: ["company"],
    exempt: { revision: settings, places },
  });
  const unproven = await start("lost", sql, {
    revision: settings,
    places: [{ at: 9, property: company }],
  });
  expect(unproven).not.toHaveProperty("exempt");
  expect(unproven).not.toHaveProperty("settled");
  expect(await start("none", sql)).not.toHaveProperty("exempt");
});
