// Times the window's navigations in WebKit, with the tool that draws the captures.
// pnpm --filter @gatekeeper/app measure [suite]...
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { build } from "vite";

const app = resolve(import.meta.dirname, "..");
const output = resolve(app, "../../.scratch/measure");
const pages = resolve(output, "pages");
// One page at a time: two would share the processor and time each other.
const plan = [
  ...Array.from({ length: 12 }, () => ["start", "profiles=2&queue=3&history=12"]),
  ...Array.from({ length: 3 }, () => ["navigate", "profiles=2&queue=5&history=20&runs=6"]),
  ...[100, 10_000].map((n) => ["result", `queue=0&history=12&rows=${n}`]),
  ...[300, 1000].map((n) => ["tables", `queue=1&tables=${n}`]),
  ...[2, 10, 100, 1000].map((n) => ["queue", `history=0&queue=${n}`]),
  ...[20, 100, 1000].map((n) => ["trail", `queue=0&daily=50&runs=6&history=${n}`]),
  ["rest", "queue=0&history=12"],
  ["rest", "queue=3&history=12&open"],
  ["rest", "queue=100&history=1000&agents=20&daily=50"],
];
// Like the captures, a caller held to one exact command line names the suites in this file.
const choice = resolve(app, "../../.scratch/measure.txt");
let only = process.argv.slice(2);
if (!only.length && existsSync(choice))
  only = readFileSync(choice, "utf8").split(/\s+/).filter(Boolean);
const names = [...new Set(plan.map(([suite]) => suite))];
const unknown = only.filter((name) => !names.includes(name));
if (unknown.length) {
  console.error(`Unknown: ${unknown.join(", ")}. Suites: ${names.join(", ")}`);
  process.exit(1);
}
const jobs = plan.filter(([suite]) => !only.length || only.includes(suite));

mkdirSync(output, { recursive: true });
rmSync(pages, { recursive: true, force: true });
await build({
  root: app,
  envDir: false,
  logLevel: "error",
  build: {
    outDir: pages,
    emptyOutDir: true,
    rollupOptions: { input: resolve(app, "captures/measure.html") },
  },
});
// The drawing tool always opens this page.
renameSync(resolve(pages, "captures/measure.html"), resolve(pages, "captures/index.html"));
const tool = resolve(output, "capture");
const run = (command, ...args) =>
  execFileSync(command, args, { stdio: ["ignore", "ignore", "inherit"], timeout: 5 * 60_000 });
const modules = ["-module-cache-path", resolve(output, "modules")];
run("xcrun", "swiftc", ...modules, resolve(import.meta.dirname, "capture.swift"), "-o", tool);

const all = [];
for (const [i, [suite, query]] of jobs.entries()) {
  const list = resolve(output, "job.json");
  const screen = { name: "sample", query, steps: [suite], width: 1200, height: 800 };
  writeFileSync(list, JSON.stringify([screen]));
  rmSync(resolve(output, "sample.json"), { force: true });
  const before = loadavg()[0];
  run(tool, pages, resolve(app, "src-tauri/tauri.conf.json"), list, output);
  const sample = JSON.parse(readFileSync(resolve(output, "sample.json"), "utf8"));
  all.push({ suite, query, load: [before, loadavg()[0]], sample });
  console.log(`${i + 1}/${jobs.length} ${suite} ${query} load ${before.toFixed(1)}`);
}
const file = resolve(output, `timings-${new Date().toISOString().replaceAll(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(all));

const stats = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return [at(0.5), at(0.1), at(0.9)].map((v) => v.toFixed(1).padStart(8)).join("");
};
// A page that failed part way still answers, with its error beside what it had measured.
const failed = all.filter(({ sample }) => !sample?.probes?.length || sample.error);
for (const { suite, query, sample } of failed)
  console.error(`${suite} ${query} failed: ${JSON.stringify(sample)}`);
console.log(`\n${"".padEnd(60)}  median     p10     p90`);
for (const { suite, query, sample } of all.filter((s) => !failed.includes(s))) {
  console.log(`${suite} ${query}  probe ${stats(sample.probes)}`);
  for (const [name, runs] of Object.entries(sample.results ?? {}))
    for (const key of ["script", "layout", "painted", "gap"])
      console.log(
        `  ${`${name} (${key}, n=${runs.length})`.padEnd(58)}${stats(runs.map((r) => r[key]))}`,
      );
}
if (failed.length) process.exitCode = 1;
// Only a complete series becomes the reference.
else cpSync(file, resolve(output, "timings.json"));
