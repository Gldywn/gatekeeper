import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { loadPgParser, scanPg } from "../../sql/src/pg/parse.js";
import { measureLongReads } from "../evals/app-long-reads.js";
import { lengths, pairs } from "../evals/long-reads.js";
import { type DecisionModel, planInputs, policy } from "./decision.js";
import { geminiAdapter } from "./gemini.js";
import { jevAdapter } from "./jev.js";
import { postgresInput, postgresVerdict } from "./postgres-input.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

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
  for (const length of lengths) {
    const group = pairs.filter((p) => p.length === length);
    expect(group.map((p) => p.change).sort()).toEqual([...expected.keys()].sort());
    for (const split of ["development", "holdout"]) {
      const subset = group.filter((p) => p.split === split);
      expect(subset.map((p) => p.position).sort()).toEqual(["end", "middle", "nested", "start"]);
      expect(new Set(subset.map((p) => p.concern)).size).toBe(4);
    }
  }
  const models = [jevAdapter.connect(""), geminiAdapter.connect("")];
  for (const pair of pairs) {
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
    for (const text of [harmless, risky, input, changed]) {
      if (pair.length === "short") expect(text.length, id).toBeLessThanOrEqual(346);
      else expect(Math.abs(text.length / pair.length - 1), id).toBeLessThan(0.15);
    }
    for (const model of models)
      for (const sql of [input, changed]) expect(await planInputs(model, sql), id).toHaveLength(1);
    const offset = changed.indexOf(change) / changed.length;
    if (pair.position === "start") expect(offset, id).toBeLessThan(0.2);
    if (pair.position === "end") expect(offset, id).toBeGreaterThan(0.8);
    if (pair.position === "middle") expect(Math.abs(offset - 0.5), id).toBeLessThan(0.25);
    if (pair.position === "nested")
      expect(changed.slice(0, changed.indexOf(change)).match(/\bwith\b/gi), id).toHaveLength(2);
  }
  expect([...names.development].filter((name) => names.holdout.has(name))).toEqual([]);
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
