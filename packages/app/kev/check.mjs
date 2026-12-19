// Proves the built helper is relocatable and isolated: it installs the bundle's files the way
// the app's installer does (only the listed regular files, owner-only modes, one executable)
// into a folder whose path contains spaces, sets the original aside, and runs the copy with an
// empty environment, with arguments, and next to hostile Python files and settings.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { BUILD } from "./inputs.mjs";

const OUT = join(BUILD, "out");
const APP = join(OUT, "GatekeeperKev.app");
const AWAY = `${APP}.away`;
if (!existsSync(APP)) throw Error("no helper to check; run kev:build");
const inventory = JSON.parse(readFileSync(join(OUT, "inventory.json"), "utf8"));

const root = mkdtempSync(join(tmpdir(), "kev check "));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const target = join(root, "moved helper");
for (const f of inventory.files) {
  const bytes = readFileSync(join(OUT, f.path));
  if (bytes.length !== f.size || createHash("sha256").update(bytes).digest("hex") !== f.sha256)
    throw Error(`${f.path} does not match the inventory`);
  const dest = join(target, f.path);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, bytes, { flag: "wx", mode: f.path === inventory.executable ? 0o700 : 0o600 });
}
const moved = join(root, "moved helper", "Gatekeeper Kev.app");
renameSync(join(target, inventory.bundle), moved);
const executable = join(moved, "Contents/MacOS/gatekeeper-kev");

// Every file here would leave a marker if Python imported or ran it.
const hostile = join(root, "hostile dir");
const markers = join(root, "markers");
mkdirSync(markers);
const plant = (path) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    `open(${JSON.stringify(join(markers, relative(root, path).replaceAll("/", "_")))}, "w")\n`,
  );
};
for (const name of ["json", "os", "numpy", "torch", "mlx", "kev", "sitecustomize", "usercustomize"])
  plant(join(hostile, `${name}.py`));
plant(join(hostile, "startup.py"));
const userSite = join(hostile, "home/.local/lib/python3.13/site-packages");
plant(join(userSite, "usercustomize.py"));
mkdirSync(userSite, { recursive: true });
writeFileSync(join(userSite, "hostile.pth"), `import usercustomize\n${hostile}\n`);
const home = join(root, "empty home");
mkdirSync(home);

const helper = (args, env, cwd = root) =>
  spawnSync(executable, args, { env, cwd, encoding: "utf8", timeout: 300_000 });
const results = [];
const expect = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `\n${detail}`}`);
};

renameSync(APP, AWAY);
try {
  const clean = helper([], { PATH: "/usr/bin:/bin", HOME: home });
  const report = clean.status === 0 ? JSON.parse(clean.stdout) : null;
  expect(
    "runs from a moved path with spaces, isolated, with a Metal result",
    report?.ok === true && report.metal.device.includes("gpu"),
    clean.stdout + clean.stderr,
  );
  if (report) console.log(JSON.stringify({ ...report, path: report.path.length }));
  expect("writes nothing in HOME", readdirSync(home).length === 0, readdirSync(home).join("\n"));

  for (const args of [["-c", "print(1)"], ["--version"], [join(hostile, "os.py")]]) {
    const r = helper(args, { PATH: "/usr/bin:/bin", HOME: home });
    expect(`refuses arguments ${args[0]}`, r.status === 64 && r.stdout === "", r.stderr);
  }

  const attacked = helper(
    [],
    {
      PATH: `${hostile}:/usr/bin:/bin`,
      HOME: join(hostile, "home"),
      PYTHONPATH: hostile,
      PYTHONHOME: hostile,
      PYTHONSTARTUP: join(hostile, "startup.py"),
      PYTHONUSERBASE: join(hostile, "home/.local"),
      PYTHONSAFEPATH: "0",
      PYTHONINSPECT: "1",
      PYTHONEXECUTABLE: join(hostile, "python"),
    },
    hostile,
  );
  const hit = readdirSync(markers);
  expect(
    "ignores the working directory, Python settings and user site",
    attacked.status === 0 && JSON.parse(attacked.stdout).ok === true && hit.length === 0,
    `exit ${attacked.status}, markers: ${hit.join(", ")}\n${attacked.stderr}`,
  );
} finally {
  renameSync(AWAY, APP);
}
console.log(`checked ${moved}, removed on exit`);
if (results.some((r) => !r.ok)) process.exit(1);
