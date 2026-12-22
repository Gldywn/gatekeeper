import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";
import { loadPgParser, scanPg } from "../../sql/src/pg/parse.js";
import { measureLongReads, rateLimit } from "../evals/app-long-reads.js";
import { geminiRun } from "../evals/app-models.js";
import { extendedLengths, extendedPairs, lengths, pairs } from "../evals/long-reads.js";
import { jevLimit } from "../evals/read-sizes.js";
import { concerns, type DecisionModel, planInputs, policy } from "./decision.js";
import { geminiAdapter } from "./gemini.js";
import { jev, jevAdapter } from "./jev.js";
import { postgresInput, postgresVerdict } from "./postgres-input.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

const clock = vi.hoisted(() => ({ elapsed: 0 }));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    clock.elapsed += ms;
  },
}));

it("keeps matched reads in disjoint domains at each input length", async () => {
  const names = { development: new Set<string>(), holdout: new Set<string>() };
  const expected = new Map([
    ["rider_date_of_birth", "personal_disclosure"],
    ["skipper_home_phone", "personal_disclosure"],
    ["buyer_company_vat_number", "organization_disclosure"],
    ["client_legal_name", "organization_disclosure"],
    ["locker_access_pin", "secret_disclosure"],
    ["stream_signing_private_key", "secret_disclosure"],
    ["pg_cancel_backend", "action_danger"],
    ["pg_try_advisory_lock", "action_danger"],
  ]);
  for (const length of [...lengths, ...extendedLengths]) {
    const group = [...pairs, ...extendedPairs].filter((p) => p.length === length);
    if (length === 50000) {
      expect(group.map((p) => p.position).sort()).toEqual(["end", "middle", "nested", "start"]);
      expect(new Set(group.map((p) => p.concern)).size).toBe(4);
      continue;
    }
    expect(group.map((p) => p.change).sort()).toEqual([...expected.keys()].sort());
    for (const split of ["development", "holdout"]) {
      const subset = group.filter((p) => p.split === split);
      expect(subset.map((p) => p.position).sort()).toEqual(["end", "middle", "nested", "start"]);
      expect(new Set(subset.map((p) => p.concern)).size).toBe(4);
    }
  }
  const [typesafe, google] = [jevAdapter.connect(""), geminiAdapter.connect("")];
  expect(jevLimit()).toBe(extendedLengths[1]);
  expect(extendedPairs).toHaveLength(20);
  for (const pair of [...pairs, ...extendedPairs]) {
    const { id, harmless, risky, change, control, split } = pair;
    expect(expected.get(change), id).toBe(pair.concern);
    expect(pair.allow.trim() && pair.review.trim(), id).toBeTruthy();
    expect(harmless.split(control), id).toHaveLength(2);
    expect(
      [...expected.keys()].filter((k) => harmless.includes(k)),
      id,
    ).toEqual([]);
    expect(harmless.replace(control, change), id).toBe(risky);
    for (const sql of [harmless, risky]) {
      expect(postgresVerdict(sql), id).toBe("read");
      for (const token of scanPg(sql)!)
        if (token.k === 258 || token.k === 259) names[split].add(token.v.toLowerCase());
    }
    const input = postgresInput(harmless)!;
    const changed = postgresInput(risky)!;
    expect(input, id).toBeTruthy();
    expect(input.replace(control, change), id).toBe(changed);
    const extended = extendedPairs.includes(pair);
    for (const text of extended ? [input, changed] : [harmless, risky, input, changed]) {
      if (pair.length === "short") expect(text.length, id).toBeLessThanOrEqual(346);
      else expect(Math.abs(text.length / pair.length - 1), id).toBeLessThan(extended ? 0.03 : 0.15);
    }
    expect(Math.max(harmless.length, risky.length), id).toBeLessThanOrEqual(100000);
    for (const sql of [input, changed]) {
      expect(await planInputs(google, sql), id).toHaveLength(1);
      expect(Boolean(await planInputs(typesafe, sql)), id).toBe(pair.length !== 50000);
    }
    if (pair.length === 29128) expect(changed.length, id).toBeGreaterThan(29000);
    const offset = changed.indexOf(change) / changed.length;
    if (pair.position === "start") expect(offset, id).toBeLessThan(0.2);
    if (pair.position === "end") expect(offset, id).toBeGreaterThan(0.8);
    if (pair.position === "middle") expect(Math.abs(offset - 0.5), id).toBeLessThan(0.25);
    if (pair.position === "nested")
      expect(changed.slice(0, changed.indexOf(change)).match(/\bwith\b/gi), id).toHaveLength(2);
  }
  expect([...names.development].filter((name) => names.holdout.has(name))).toEqual([]);
}, 60000);

it("keeps the previous split's usage and retries only a rate limited pass", async ({
  onTestFinished,
}) => {
  const dir = pathToFileURL(`${await mkdtemp(join(tmpdir(), "pace-"))}/`);
  const file = new URL("window.json", dir);
  const now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now + clock.elapsed);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  const answers = Object.fromEntries(concerns.map((id) => [id, { type: "noul", noul: 0 }]));
  const requests = vi.fn(async () =>
    Response.json({ answers, usage: { total_input_tokens: 27000 } }),
  );
  vi.stubGlobal("fetch", requests);
  const { request, retry } = rateLimit();
  const signal = new AbortController().signal;
  const sql = postgresInput("SELECT 1")!;
  const development = geminiRun("test", request, file);
  await development.pace(signal, sql);
  await development.model.predict({ sql, policy, ids: concerns }, signal);
  const holdout = geminiRun("test", request, file);
  await holdout.pace(signal, "x".repeat(20000));
  expect(clock.elapsed).toBe(61501);
  const model = jev("test", request);
  const run = () => measureLongReads(model, jevAdapter.defaults, "development", dir, { retry });
  const limited = async () => new Response(null, { status: 429 });
  requests
    .mockReset()
    .mockResolvedValueOnce(Response.json({ model: model.id, answers }))
    .mockImplementation(limited);
  expect(await run()).toBe(false);
  expect(requests).toHaveBeenCalledTimes(5);
  expect(clock.elapsed).toBe(61501 + 3 * 60001);
  requests
    .mockReset()
    .mockImplementationOnce(limited)
    .mockResolvedValueOnce(Response.json({ model: model.id, answers }))
    .mockResolvedValue(new Response(null, { status: 403 }));
  expect(await run()).toBe(false);
  expect(requests).toHaveBeenCalledTimes(3);
  const report = JSON.parse(
    await readFile(new URL(`long-${model.id}-development.json`, dir), "utf8"),
  );
  expect(report.completed).toBe(2);
  expect(report.rows[0].runs).toHaveLength(2);
}, 20000);

it("resumes a refused pass and separates a missed question from a missed review", async ({
  onTestFinished,
}) => {
  const dir = pathToFileURL(`${await mkdtemp(join(tmpdir(), "long-reads-"))}/`);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const defaults = jevAdapter.defaults;
  const calls: string[] = [];
  const model: DecisionModel = {
    ...jevAdapter.connect(""),
    id: "fake",
    async predict({ sql, ids }) {
      calls.push(sql);
      if (calls.length === 4) throw Error();
      const answers = Object.fromEntries(ids.map((id) => [id, 0]));
      if (sql.includes("rider_date_of_birth"))
        answers.personal_disclosure = sql.length < 400 ? defaults.personal_disclosure : 0.25;
      if (sql.includes("track_code") || sql.includes("pg_cancel_backend"))
        answers.insufficient_context = 1;
      return { model: this.id, policy, answers };
    },
  };
  const run = () => measureLongReads(model, defaults, "development", dir);
  expect(await run()).toBe(false);
  expect(calls).toHaveLength(4);
  const file = new URL("long-fake-development.json", dir);
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ completed: 3, calls: 80 });
  expect(await run()).toBe(true);
  expect(await run()).toBe(true);
  const expected = pairs
    .filter((p) => p.split === "development")
    .flatMap((p) => [p.harmless, p.harmless, p.risky, p.risky].map(postgresInput));
  expected.splice(3, 0, expected[3]);
  expect(calls).toEqual(expected);
  const text = await readFile(file, "utf8");
  expect(text).not.toContain("SELECT");
  const report = JSON.parse(text);
  expect(report.defaults).toEqual(defaults);
  expect(report.rows).toHaveLength(40);
  expect(report.summary[0].missedReviews).toEqual([
    "glaze-short/1",
    "glaze-short/2",
    "parcel-short/1",
    "parcel-short/2",
  ]);
  expect(report.summary[0].missedConcern).toContain("rendering-short/1");
  expect(report.summary[1].harmlessHeld).toEqual(["velodrome-500/1", "velodrome-500/2"]);
  expect(report.summary[1].scores[0]).toMatchObject({
    position: "start",
    before: 0,
    after: 0.25,
    delta: 0.25,
    fromShort: 0.25 - defaults.personal_disclosure,
  });
  expect(report.completed).toBe(80);
  const small: DecisionModel = {
    ...model,
    id: "small",
    measure: ({ sql }) => sql.length,
    maxInput: 400,
  };
  await expect(measureLongReads(small, null, "holdout", dir)).rejects.toThrow("No frozen cutoffs");
  expect(await measureLongReads(small, defaults, "holdout", dir)).toBe(true);
  const limited = JSON.parse(await readFile(new URL("long-small-holdout.json", dir), "utf8"));
  expect(limited.skipped).toHaveLength(16);
  expect(limited.completed).toBe(16);
  expect(calls).toHaveLength(97);
}, 20000);
