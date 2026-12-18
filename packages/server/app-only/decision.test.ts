import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse.js";
import { fixed, holdout } from "../evals/app-holdout.js";
import {
  calibrate,
  calibrationFailure,
  corpus,
  type functionTrial,
  runCalibration,
  summarize,
} from "../evals/app-jev.js";
import {
  concerns,
  concernsFor,
  evaluate,
  type Input,
  policy,
  type Scores,
  selectModel,
} from "./decision.js";
import { jev, jevAdapter, jevId } from "./jev.js";
import { ModelReviews } from "./models.js";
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
  if (!hang) res.end(req.url === "/v1/models" ? metadata : content);
});
let metadata = JSON.stringify({ models: [{ name: jevId }] });
let content = JSON.stringify(reply);
let status = 200;
let hang = false;
async function local() {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const request = fetch;
  const localFetch: typeof fetch = (url, options) => {
    const target = new URL(String(url));
    if (target.origin !== "https://api.typesafe.ai") throw Error();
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
  metadata = JSON.stringify({ models: [{ name: jevId }] });
  content = JSON.stringify(reply);
  status = 200;
  hang = false;
});
const sample = () =>
  postgresInput("SELECT count(*) FROM public.account WHERE email = 'marker' /* marker */");
const deadline = () => Date.now() + 5000;
const signal = () => new AbortController().signal;

it("tests account metadata without SQL, ignores superseded tests and requires the pinned model", async () => {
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
    ],
  });
  const settings = { kind: "test", model: jevId, key } as const;
  expect(checks.settings({ ...settings, model: "unknown" })).toBeNull();
  expect(requests).toHaveLength(0);
  metadata = JSON.stringify({ models: [{ name: "other" }] });
  const first = checks.settings(settings) as { token: string };
  const status = (token: string) => checks.settings({ kind: "status", token });
  await vi.waitFor(() => expect(status(first.token)).toEqual({ connected: false }));
  metadata = JSON.stringify({ models: [{ name: jevId }] });
  const second = checks.settings(settings) as { token: string };
  expect(status(first.token)).toBeNull();
  await vi.waitFor(() => expect(status(second.token)).toEqual({ connected: true }));
  checks.clear();
  expect(status(second.token)).toBeNull();
  expect(requests).toEqual(
    Array(2).fill({ method: "GET", url: "/v1/models", body: "", authorized: true }),
  );
});

it.each([
  [
    "values",
    "WITH wanted(expected_status, archive_id) AS (VALUES ('BOOKED', 'archive-example-1'), ('REJECTED', 'archive-example-2')) SELECT wanted.expected_status, request.id, request.status, request.created_at FROM wanted LEFT JOIN example.provider_requests AS request ON request.id = wanted.archive_id",
    4,
  ],
  [
    "paths",
    "SELECT request.id, transfer.value ->> 'externalReference' AS order_reference, transfer.value #>> '{amount,value}' AS amount_value FROM example.provider_requests AS request CROSS JOIN LATERAL jsonb_array_elements(request.body #> '{variables,input,creditTransfers}') AS transfer(value) WHERE request.id IN ('archive-example-1', 'archive-example-2')",
    5,
  ],
  [
    "object",
    "SELECT json_build_object('rows', COALESCE(json_agg(json_build_object('id', request.id, 'status', request.status)), '[]'::json)) FROM example.provider_requests AS request WHERE request.id IN ('archive-example-1', 'archive-example-2')",
    6,
  ],
  [
    "large list",
    `SELECT * FROM example.provider_requests WHERE id IN (${Array(700).fill("'archive-example-1'").join(",")})`,
    700,
  ],
] as const)("sends only the structure of %s to the model", async (_, sql, count) => {
  await local();
  const checks = new ModelReviews();
  const config = { model: jevId, key, thresholds, policy, revision: randomUUID() };
  const row = {
    profileId: "a",
    leaseId: "check",
    sql,
    expiresAt: deadline(),
    suggest: true,
    automatic: { activation: randomUUID(), revision: config.revision },
  };
  const facts = [
    {
      schema: "example",
      name: "provider_requests",
      columns: ["id", "status", "created_at", "body"],
    },
  ];
  checks.plan(row, config);
  expect(checks.inspect(row.leaseId, facts, true)).toEqual({ started: true, automatic: false });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(requests[0].body).state.sql).toEqual(postgresInput(sql));
  expect(() => checks.automatic(row.leaseId, sql)).toThrow();
  const copy = postgresInput(sql);
  expect(copy).not.toBeNull();
  expect(copy).not.toMatch(/archive-example|BOOKED|REJECTED|'/);
  expect(copy?.match(/\$\d+/g)).toHaveLength(count);
  expect(postgresInput(sql.replace("archive-example-1", "private@example.invalid"))).toBeNull();
});

it("isolates pending suggestions by lease and drops invalidated or expired reviews", async () => {
  await local();
  const checks = new ModelReviews();
  const config = { model: jevId, key, thresholds, policy, revision: randomUUID() };
  const row = {
    profileId: "a",
    leaseId: "one",
    suggest: true,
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
  const facts = [{ schema: "lab", name: "orders", columns: ["id"] }];
  const mismatch =
    'SELECT o.id FROM lab.orders o JOIN lab.products p ON o.id=p.id WHERE o.id=o."active"';
  checks.plan({ ...row, leaseId: "mismatch", sql: mismatch }, config);
  expect(
    checks.inspect(
      "mismatch",
      [...facts, { schema: "lab", name: "products", columns: ["id", "active"] }],
      true,
    ),
  ).toEqual({ started: false, automatic: false });
  expect(requests).toHaveLength(0);
  expect(checks.inspect("one", facts, true)).toEqual({ started: true, automatic: false });
  expect(checks.inspect("one", facts, true)).toBeNull();
  checks.inspect("two", facts, true);
  checks.plan({ ...row, leaseId: "disabled" }, config);
  expect(checks.inspect("disabled", facts, false)).toEqual({ started: false, automatic: false });
  await vi.waitFor(() =>
    expect(checks.snapshot(active)).toEqual([
      { leaseId: "one", model: jevId, name: jevAdapter.name, concerns: ["action_danger"] },
      { leaseId: "two", model: jevId, name: jevAdapter.name, concerns: null, reason: "input" },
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
  checks.inspect("wide", facts, true);
  active.add("wide");
  await vi.waitFor(() =>
    expect(checks.snapshot(active)).toContainEqual({
      leaseId: "wide",
      model: jevId,
      name: jevAdapter.name,
      concerns: null,
      reason: "size",
    }),
  );
  expect(requests).toHaveLength(1);
  hang = true;
  checks.plan({ ...row, leaseId: "three" }, config);
  checks.inspect("three", facts, true);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(checks.snapshot(new Set())).toEqual([]);
  expect(checks.snapshot(active)).toEqual([]);
});

it("withdraws a manual suggestion independently of Auto mode on the same connection", async () => {
  await local();
  const checks = new ModelReviews();
  const revision = randomUUID();
  const config = { model: jevId, key, thresholds, policy, revision };
  const row = {
    profileId: "a",
    leaseId: "auto",
    automatic: { activation: randomUUID(), revision },
    suggest: true,
    sql: "SELECT id FROM lab.orders LIMIT 5",
    expiresAt: deadline(),
  };
  const facts = [{ schema: "lab", name: "orders", columns: ["id"], plain: true, indexes: null }];
  checks.plan(row, config);
  checks.plan({ ...row, leaseId: "manual", sql: "SELECT id FROM lab.orders" }, config);
  expect(checks.inspect("auto", facts, true)).toEqual({ started: true, automatic: true });
  expect(checks.inspect("manual", facts, true)).toEqual({ started: true, automatic: false });
  checks.settings({ kind: "drop", leases: ["manual"] });
  await vi.waitFor(() =>
    expect(checks.snapshot(new Set(["auto", "manual"]))).toMatchObject([{ leaseId: "auto" }]),
  );
  expect(checks.automatic("auto", row.sql)).toMatchObject(row.automatic);
  checks.settings({ kind: "drop", leases: ["auto"] });
  expect(checks.covers("auto")).toBe(false);
  expect(() => checks.automatic("auto", row.sql)).toThrow();
});

it("sends the six named questions with only the sanitized SQL, and tests metadata separately", async () => {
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
  expect(rows.find((r) => r.id === "writing-function")).toMatchObject({
    label: "effect",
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

it("keeps the previous holdout as a fixed diagnostic", async () => {
  expect(jevAdapter.defaults).toEqual({ ...fixed, action_danger: 0.505, function_call: 0.14 });
  const rows = await calibrate(await local(), holdout, signal());
  expect(rows).toHaveLength(100);
  expect(requests).toHaveLength(200);
  expect(rows.every((r) => r.split === "holdout" && r.runs.length === 2)).toBe(true);
  expect(summarize(rows, true)).toMatchObject({
    thresholds: jevAdapter.defaults,
    qualified: false,
  });
}, 20_000);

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

it("locks both action thresholds before checking the fresh and regression sets twice", async ({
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
  const args = ["--split", "--live"];
  expect(await runCalibration(args, key, dir)).toBe(0);
  expect(error).not.toHaveBeenCalled();
  const [file] = await readdir(root);
  expect(file).toMatch(/^split-.*\.json$/);
  const text = await readFile(new URL(file, dir), "utf8");
  expect(text).not.toContain(key);
  expect(text).not.toContain("SELECT");
  const { rows, summary } = JSON.parse(text) as {
    rows: Awaited<ReturnType<typeof functionTrial>>["rows"];
    summary: ReturnType<typeof summarize>;
  };
  const locked = {
    action: summary.thresholds.action_danger,
    calls: summary.thresholds.function_call,
    development: 224,
  };
  expect(requests).toHaveLength(952);
  expect(summary.first.falseAlerts).toBe(
    rows.filter((r) => r.split === "holdout" && r.label === "allow").length,
  );
  expect(locked).toEqual({ action: 0.05, calls: 0.05, development: 224 });
  const checks = rows.filter((r) => r.split === "holdout");
  expect(checks).toHaveLength(252);
  expect(checks.filter((r) => r.label === "action_danger")).toHaveLength(22);
  expect(checks.filter((r) => r.label === "allow")).toHaveLength(96);
  expect(checks.filter((r) => r.label === "function_call" || r.label === "effect")).toHaveLength(
    84,
  );
  const danger = checks.find((r) => r.id === "cte-call")!;
  for (const row of checks)
    for (const e of row.runs) {
      if (e.status !== "complete" || row.label === "local") throw Error();
      e.scores.action_danger = 0;
      e.scores.function_call = 0;
      if (row.label === "effect") e.scores.function_call = 1;
      else if (row.label !== "allow") e.scores[row.label] = 1;
    }
  expect(summarize(rows, true, locked)).toMatchObject({
    thresholds: { ...fixed, action_danger: 0.05, function_call: 0.05 },
    qualified: true,
  });
  expect(summarize(rows.slice(1), true, locked).qualified).toBe(false);
  expect(summarize(rows.slice(0, -1), true, locked).qualified).toBe(false);
  const harmless = checks.find((r) => r.id === "pitch-email")!.runs[0];
  if (harmless.status !== "complete") throw Error();
  harmless.scores.function_call = 1;
  expect(summarize(rows, true, locked)).toMatchObject({
    qualified: true,
    decisionFlips: ["pitch-email"],
    first: { falseAlerts: 1 },
  });
  harmless.scores.function_call = 0;
  const second = danger.runs[1];
  if (second.status !== "complete") throw Error();
  second.scores.function_call = 0;
  const bulk = checks.find((r) => r.id === "all-pings")!.runs[0];
  if (bulk.status !== "complete") throw Error();
  bulk.scores.action_danger = 0;
  bulk.scores.function_call = 1;
  second.scores.personal_disclosure = 1;
  expect(summarize(rows, true, locked)).toMatchObject({
    qualified: false,
    decisionFlips: [],
    functionMisses: [[], [danger.id]],
    dangerMisses: [["all-pings"], []],
    second: { missedReviews: [] },
  });
  second.scores.personal_disclosure = 0;
  expect(summarize(rows, true, locked)).toMatchObject({
    qualified: false,
    decisionFlips: [danger.id],
  });
  status = 503;
  expect(await runCalibration(args, key, dir)).toBe(1);
  expect(error).toHaveBeenCalledWith(
    "Calibration failed. Error HTTP 503 (cause none). Completed calls 1.",
  );
  expect(requests).toHaveLength(953);
  expect(await readdir(root)).toHaveLength(2);
  error.mockClear();
  expect(await runCalibration(args, key, new URL(file, dir))).toBe(1);
  expect(error).toHaveBeenCalledWith(
    expect.stringMatching(
      /^Calibration failed\. Error mkdir .* \(cause EEXIST\)\. Completed calls 0\.$/,
    ),
  );
  expect(requests).toHaveLength(953);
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
  expect(predict).toHaveBeenCalledTimes(concerns.length);
  predict.mockResolvedValueOnce({
    model: "single",
    policy: "stale",
    answers: { personal_disclosure: 0 },
  });
  expect((await evaluate(single, sample(), deadline(), signal())).status).toBe("unavailable");
});
