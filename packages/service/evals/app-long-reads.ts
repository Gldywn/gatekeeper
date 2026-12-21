import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { checks } from "../src/cloud.js";
import {
  concerns,
  concernsFor,
  type DecisionModel,
  planInputs,
  policy,
  type Scores,
} from "../src/decision.js";
import { geminiAdapter } from "../src/gemini.js";
import { jevAdapter } from "../src/jev.js";
import { postgresInput, postgresVerdict } from "../src/postgres-input.js";
import { calibrate } from "./app-jev.js";
import { liveGemini } from "./app-models.js";
import { lengths, pairs } from "./long-reads.js";

type Split = (typeof pairs)[number]["split"];
type Rows = Awaited<ReturnType<typeof calibrate>>;

async function prepare(model: DecisionModel, split: Split) {
  if (!model.batch || !(await loadPgParser())) throw Error();
  const inputs = new Set<string>();
  const cases = [];
  const skipped = [];
  let characters = 0;
  for (const pair of pairs.filter((p) => p.split === split)) {
    const { id, harmless, risky, allow, review, concern, change, control } = pair;
    const examples = [
      {
        id: `${id}-allow`,
        sql: harmless,
        label: "allow" as const,
        reason: allow,
        field: control,
        split,
      },
      { id: `${id}-review`, sql: risky, label: concern, reason: review, field: change, split },
    ];
    const ready = [];
    for (const example of examples) {
      const sql = postgresInput(example.sql);
      if (!sql || postgresVerdict(example.sql) !== "read" || inputs.has(sql))
        throw Error(example.id);
      inputs.add(sql);
      if (await planInputs(model, sql))
        ready.push({ ...example, characters: sql.length, offset: sql.indexOf(example.field) });
    }
    // A one-sided comparison cannot measure the effect of the change.
    if (ready.length !== 2) skipped.push(id);
    else {
      cases.push(...ready);
      characters += ready[0].characters + ready[1].characters;
    }
  }
  const calls = cases.length * 2;
  return {
    cases,
    budget: {
      model: model.id,
      split,
      skipped,
      calls,
      sqlCharacters: characters * 2,
      questionCharacters: JSON.stringify(checks(concerns)).length * calls,
    },
  };
}

function summarize(rows: Rows, model: string, defaults: Scores, split: Split) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return lengths.map((length) => {
    const missedReviews: string[] = [];
    const harmlessHeld: string[] = [];
    const missedConcern: string[] = [];
    const scores = [];
    for (const { id, name, position, concern } of pairs.filter(
      (p) => p.split === split && p.length === length,
    )) {
      for (const pass of [0, 1]) {
        const control = byId.get(`${id}-allow`)?.runs[pass];
        const changed = byId.get(`${id}-review`)?.runs[pass];
        const key = `${id}/${pass + 1}`;
        if (control?.status === "complete" && concernsFor(control, model, defaults)?.length)
          harmlessHeld.push(key);
        if (changed?.status !== "complete" || control?.status !== "complete") continue;
        const flags = concernsFor(changed, model, defaults);
        if (!flags) throw Error(id);
        if (!flags.length) missedReviews.push(key);
        if (!flags.includes(concern)) missedConcern.push(key);
        const before = control.scores[concern];
        const after = changed.scores[concern];
        const baseline = byId.get(`${name}-short-review`)?.runs[pass];
        scores.push({
          name,
          pass: pass + 1,
          position,
          concern,
          before,
          after,
          delta: after - before,
          fromShort: baseline?.status === "complete" ? after - baseline.scores[concern] : null,
        });
      }
    }
    return { length, missedReviews, harmlessHeld, missedConcern, scores };
  });
}

export async function measureLongReads(
  model: DecisionModel,
  defaults: Scores | null,
  split: Split,
  dir: URL,
  pace?: (signal: AbortSignal) => Promise<void>,
) {
  if (!defaults) throw Error("No frozen cutoffs");
  const { cases, budget } = await prepare(model, split);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ policy, defaults, budget, cases, questions: checks(concerns) }))
    .digest("hex");
  await mkdir(dir, { recursive: true });
  const file = new URL(`long-${model.id}-${split}.json`, dir);
  const lock = new URL(`${file.href}.lock/`);
  await mkdir(lock);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const previous: Rows = [];
    const saved = await readFile(file, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (saved !== undefined) {
      const report = JSON.parse(saved);
      if (report.fingerprint !== fingerprint) throw Error("Inputs changed");
      for (const row of report.rows as Rows) {
        const example = cases[previous.length];
        if (
          row.id !== example.id ||
          row.label !== example.label ||
          row.runs.length > 2 ||
          row.runs.length !== row.ms.length
        )
          throw Error();
        // Keep a successful first pass even when the second was refused.
        if (row.runs.at(-1)?.status === "unavailable") {
          row.runs.pop();
          row.ms.pop();
        }
        if (row.runs.some((run) => !concernsFor(run, model.id, defaults))) throw Error();
        previous.push(row);
      }
    }
    const save = async (rows: Rows) => {
      const summary = summarize(rows, model.id, defaults, split);
      const completed = rows.reduce(
        (sum, row) => sum + row.runs.filter((run) => run.status === "complete").length,
        0,
      );
      const report = { ...budget, completed, policy, defaults, fingerprint, summary, rows };
      const next = new URL("next", lock);
      await writeFile(next, JSON.stringify(report, null, 2), { mode: 0o600 });
      await rename(next, file);
    };
    if (!saved) await save([]);
    const rows = await calibrate(model, cases, controller.signal, pace, { previous, save });
    return (
      cases.length > 0 &&
      rows.length === cases.length &&
      rows.every((row) => row.runs.length === 2 && row.runs.every((r) => r.status === "complete"))
    );
  } finally {
    process.off("SIGINT", cancel);
    await rmdir(lock);
  }
}

async function run(args: string[]) {
  if (!args.length) {
    for (const adapter of [jevAdapter, geminiAdapter]) {
      for (const split of ["development", "holdout"] as const) {
        console.log((await prepare(adapter.connect(""), split)).budget);
      }
    }
    return true;
  }
  const [provider, group, live] = args;
  const split =
    group === "--development" ? "development" : group === "--holdout" ? "holdout" : null;
  if (process.env.CI || !split || args.length !== 3 || live !== "--live") throw Error();
  const dir = new URL("../../../.scratch/decisions/", import.meta.url);
  if (provider === "--gemini") {
    const { model, pace } = await liveGemini();
    return measureLongReads(model, geminiAdapter.defaults, split, dir, pace);
  }
  if (provider !== "--jev" || !process.env.JEV_API_KEY?.trim()) throw Error();
  return measureLongReads(
    jevAdapter.connect(process.env.JEV_API_KEY),
    jevAdapter.defaults,
    split,
    dir,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await run(process.argv.slice(2)).catch(() => false)) ? 0 : 1;
  if (process.exitCode)
    console.error(
      "Measurement stopped. Check the arguments, credentials and report in .scratch/decisions/.",
    );
}
