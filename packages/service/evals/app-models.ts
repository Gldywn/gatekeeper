import { spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { type DecisionModel, planInputs, policy, type Scores } from "../src/decision.js";
import { gemini, geminiDefaults, geminiId } from "../src/gemini.js";
import { laya, layaDefaults } from "../src/laya.js";
import { postgresInput } from "../src/postgres-input.js";
import { geminiHoldout } from "./app-gemini-holdout.js";
import { calibrate, summarizeModel } from "./app-jev.js";
import { development, holdout as layaHoldout } from "./app-model-cases.js";

export async function preflight(model: DecisionModel) {
  if (!(await loadPgParser())) throw Error();
  const inputs = new Set<string>();
  const cases = [...development, ...layaHoldout];
  if (model.id === geminiId) cases.push(...geminiHoldout);
  for (const { id, sql } of cases) {
    const input = postgresInput(sql);
    if (!input || !(await planInputs(model, input)) || inputs.has(input)) throw Error(id);
    inputs.add(input);
  }
}

export async function measure(
  model: DecisionModel,
  dir: URL,
  defaults?: Scores,
  pace?: (signal: AbortSignal) => Promise<void>,
) {
  const holdout = model.id === geminiId ? geminiHoldout : layaHoldout;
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
    const rows = await calibrate(model, cases, controller.signal, pace);
    const summary = summarizeModel(rows, model.id, defaults && { defaults, holdout });
    const report = { policy, model: model.id, summary, rows };
    await writeFile(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(summary));
    return defaults
      ? summary.qualified
      : summary.measured === development.length && !!summary.thresholds;
  } finally {
    process.off("SIGINT", cancel);
  }
}

async function run(args: string[]) {
  if (args[0] === "--laya") {
    const native = spawn(
      fileURLToPath(new URL("../../app/src-tauri/target/debug/examples/laya", import.meta.url)),
      [],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const model = laya(native.stdout, native.stdin);
    try {
      if (args.length === 1) {
        await preflight(model);
        console.log({ development: development.length, holdout: layaHoldout.length });
        return true;
      }
      if (args.length !== 2 || !["--development", "--holdout"].includes(args[1])) throw Error();
      return await measure(
        model,
        new URL("../../../.scratch/decisions/", import.meta.url),
        args[1] === "--holdout" ? layaDefaults : undefined,
      );
    } finally {
      native.stdin.end();
    }
  }
  await preflight(gemini(""));
  if (args.length === 0) {
    console.log({ development: development.length, holdout: geminiHoldout.length });
    return true;
  }
  if (
    args.length !== 2 ||
    !["--development", "--holdout"].includes(args[0]) ||
    args[1] !== "--live"
  )
    throw Error();
  const dir = new URL("../../../.scratch/decisions/", import.meta.url);
  const { model, pace } = geminiRun(await geminiKey());
  return measure(model, dir, args[0] === "--holdout" ? geminiDefaults : undefined, pace);
}

export async function geminiKey() {
  if (process.env.CI || !process.env.GEMINI_API_KEY_FILE) throw Error();
  const handle = await open(process.env.GEMINI_API_KEY_FILE, "r");
  let key: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw Error();
    key = (await handle.readFile("utf8")).trim();
  } finally {
    await handle.close();
  }
  if (!/^[!-~]{1,4096}$/.test(key)) throw Error();
  return key;
}

export function geminiRun(key: string, request = fetch, file?: URL) {
  let window: { time: number; tokens: number }[] = [];
  let estimate = 1400;
  const pace = async (signal: AbortSignal, sql = "") => {
    if (file) {
      window = await readFile(file, "utf8").then(
        (text) => JSON.parse(text),
        (error) => {
          if (error.code !== "ENOENT") throw error;
          return [];
        },
      );
      // Numbered parameters are denser than prose. Reserve the next request too.
      estimate = Math.ceil(sql.length / 2) + 1000;
    }
    await wait(1500, undefined, { signal });
    while (window.length && window[0].time <= Date.now() - 60_000) window.shift();
    while (
      window.length &&
      window.reduce((sum, r) => sum + r.tokens, file ? estimate : 0) > 36_000
    ) {
      await wait(Math.max(0, window.shift()!.time + 60_001 - Date.now()), undefined, { signal });
    }
  };
  const model = gemini(key, async (url, options) => {
    const response = await request(url, options);
    if (!response.ok) console.error("HTTP", response.status);
    else {
      const { usage } = (await response.clone().json()) as {
        usage?: { total_input_tokens: number };
      };
      window.push({ time: Date.now(), tokens: usage?.total_input_tokens ?? estimate });
      if (file) await writeFile(file, JSON.stringify(window), { mode: 0o600 });
    }
    return response;
  });
  return { model, pace };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await run(process.argv.slice(2)).catch(() => false)) ? 0 : 1;
}
