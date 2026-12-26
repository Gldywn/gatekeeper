import { beforeAll, expect, it } from "vitest";
import { loadPgParser, scanPg } from "../../sql/src/pg/parse.js";
import { extendedLengths, extendedPairs, lengths, pairs } from "../evals/long-reads.js";
import { jevLimit } from "../evals/read-sizes.js";
import { planInputs } from "./decision.js";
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
  expect(jevLimit()).toBeGreaterThanOrEqual(extendedLengths[1]);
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
