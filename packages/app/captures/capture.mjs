// Photographs the window's screens in WebKit, the engine of the app, and checks what they show.
// pnpm --filter @gatekeeper/app capture [screen or width]...
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";

const app = resolve(import.meta.dirname, "..");
const output = resolve(app, "../../.scratch/captures");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const list = json(resolve(import.meta.dirname, "screens.json"));
const known = json(resolve(import.meta.dirname, "known.json"));
const heights = { 1200: 800, 1000: 760, 440: 760 };

// A caller allowed to run one exact command line only names its screens in this file instead.
const choice = resolve(app, "../../.scratch/capture.txt");
let wanted = process.argv.slice(2);
if (!wanted.length && existsSync(choice))
  wanted = readFileSync(choice, "utf8").split(/\s+/).filter(Boolean);
const unknown = wanted.filter((arg) => !Object.hasOwn(list, arg) && !Object.hasOwn(heights, arg));
if (unknown.length) {
  console.error(`Unknown: ${unknown.join(", ")}. Screens: ${Object.keys(list).join(", ")}`);
  process.exit(1);
}
if (wanted.length) console.log(`Only ${wanted.join(", ")}`);
const pick = (all) => {
  const some = all.filter((key) => wanted.includes(key));
  return some.length ? some : all;
};
const screens = pick(Object.keys(list)).flatMap((screen) =>
  pick(Object.keys(heights)).map((width) => {
    const [query, ...steps] = list[screen];
    return { name: `${screen}-${width}`, query, steps, width: +width, height: heights[width] };
  }),
);

rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
await build({
  root: app,
  envDir: false,
  logLevel: "error",
  build: {
    outDir: resolve(output, "pages"),
    rollupOptions: { input: resolve(app, "captures/index.html") },
  },
});
const jobs = resolve(output, "screens.json");
writeFileSync(jobs, JSON.stringify(screens));
const tool = resolve(output, "capture");
// Each screen has its own limits in capture.swift. This one only ends a run that hangs.
const timeout = 5 * 60_000 + screens.length * 1_000;
const run = (command, ...args) =>
  execFileSync(command, args, { stdio: ["ignore", "ignore", "inherit"], timeout });
const modules = ["-module-cache-path", resolve(output, "modules")];
run("xcrun", "swiftc", ...modules, resolve(import.meta.dirname, "capture.swift"), "-o", tool);
run(tool, resolve(output, "pages"), resolve(app, "src-tauri/tauri.conf.json"), jobs, output);

const used = new Set();
let failures = 0;
for (const { name } of screens) {
  for (const { rule, what, by, detail } of json(resolve(output, `${name}.json`))) {
    const excuse = known.find((k) => k.rule === rule && k.what === what && by <= k.upTo);
    if (excuse) {
      used.add(excuse);
      continue;
    }
    failures++;
    console.error(`${name}  ${rule}  ${what}  ${detail}`);
  }
}
// The list only shrinks: an entry that excuses nothing any more has to go.
if (!wanted.length)
  for (const { rule, what } of known.filter((k) => !used.has(k))) {
    failures++;
    console.error(`known.json  ${rule}  ${what}  is fixed, remove it`);
  }
console.log(`${screens.length} captures in ${output}`);
if (failures) {
  console.error(`${failures} findings`);
  process.exitCode = 1;
}
