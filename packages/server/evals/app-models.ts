import { mkdir, open, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPgParser } from "../../plugin/src/sql/pg/parse.js";
import { type DecisionModel, planInputs, policy, type Scores } from "../app-only/decision.js";
import { gemini } from "../app-only/gemini.js";
import { postgresInput } from "../app-only/postgres-input.js";
import { calibrate, summarizeModel } from "./app-jev.js";
import { development, holdout } from "./app-model-cases.js";

export async function preflight(model: DecisionModel) {
  if (!(await loadPgParser())) throw Error();
  const inputs = new Set<string>();
  for (const { sql } of [...development, ...holdout]) {
    const input = postgresInput(sql);
    if (!input || !planInputs(model, input) || inputs.has(input)) throw Error();
    inputs.add(input);
  }
}

export async function measure(model: DecisionModel, dir: URL, defaults?: Scores) {
  const cases = defaults ? holdout : development;
  await preflight(model);
  await mkdir(dir, { recursive: true });
  const file = new URL(`${model.id}-${cases[0].split}.json`, dir);
  // Reserve the report before the first call to prevent accidental reruns.
  await writeFile(file, "", { flag: "wx", mode: 0o600 });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const rows = await calibrate(model, cases, controller.signal);
    const summary = summarizeModel(rows, model.id, defaults && { defaults, holdout });
    const report = { policy, model: model.id, summary, rows };
    await writeFile(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(summary));
    return defaults ? summary.qualified : summary.measured === development.length;
  } finally {
    process.off("SIGINT", cancel);
  }
}

async function run(args: string[]) {
  await preflight(gemini(""));
  if (args.length === 0) {
    console.log({ development: development.length, holdout: holdout.length });
    return true;
  }
  if (args.length !== 2 || args[0] !== "--development" || args[1] !== "--live") throw Error();
  const dir = new URL("../../../.orch/295/gemini/", import.meta.url);
  const handle = await open(new URL("gemini.key", dir), "r");
  let key: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw Error();
    key = (await handle.readFile("utf8")).trim();
  } finally {
    await handle.close();
  }
  if (!/^[!-~]{1,4096}$/.test(key)) throw Error();
  const model = gemini(key, async (url, options) => {
    const response = await fetch(url, options);
    if (!response.ok) console.error("HTTP", response.status);
    return response;
  });
  return measure(model, dir);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await run(process.argv.slice(2)).catch(() => false)) ? 0 : 1;
}
