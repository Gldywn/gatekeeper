// Proves Kev in the proof app, in its own data folder: installation, scoring, removal, another
// installation, then a restart with nothing left to install from.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BUILD, KEV, MODELS, ROOT } from "./inputs.mjs";
import { OUT } from "./variant.mjs";

const options = process.argv.slice(2).filter((arg) => arg !== "--proof");
// The app then downloads the small model files itself, to prove its route to the Hub.
const hub = options[0] === "--hub";
if (options.length > Number(hub)) throw Error("usage: kev:proof [--hub]");

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const signed = Boolean(read(join(OUT, "inventory.json")).signature?.team);
const identity = process.env.GATEKEEPER_SIGNING_IDENTITY ?? "-";
if (signed !== (identity !== "-"))
  throw Error("sign the proof helper and the app with the same identity, or neither");

const source = join(BUILD, "source");
const empty = join(BUILD, "source-empty");
for (const folder of [source, empty]) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { mode: 0o700 });
  copyFileSync(join(OUT, "pin.json"), join(folder, "pin.json"));
}
const clone = (from, name) => copyFileSync(from, join(source, name), constants.COPYFILE_FICLONE);
clone(join(OUT, "GatekeeperKev.zip"), "GatekeeperKev.zip");
const files = read(join(KEV, "models.json")).files;
for (const f of files) if (!hub || f.size > 20e6) clone(join(MODELS, f.path), f.path);

const state = join(ROOT, ".scratch/state", randomUUID());
mkdirSync(state, { recursive: true, mode: 0o700 });
const app = join(KEV, "..");
const contents = join(app, "src-tauri/target/debug/bundle/macos/Gatekeeper.app/Contents");
const { HOME, PATH, USER } = process.env;
let group;
const stop = () => {
  try {
    if (group) process.kill(-group, "SIGKILL");
  } catch {}
};
const timer = setTimeout(stop, 40 * 60_000);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

async function run(command, args, variables) {
  const child = spawn(command, args, {
    cwd: app,
    env: { HOME, PATH, USER, TMPDIR: state, ...variables },
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  group = child.pid;
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  const [code, signal] = await once(child, "close");
  group = undefined;
  if (code !== 0) throw Error(`${command} exited with ${signal ?? code}`);
  return output;
}

function check(output, lines) {
  for (const line of lines) if (!output.includes(line)) throw Error(`missing: ${line}`);
  const pids = [...output.matchAll(/^kev pid=(\d+) ready/gm)].map((m) => Number(m[1]));
  if (!pids.length) throw Error("the helper never got ready");
  for (const pid of pids) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = error.code !== "ESRCH";
    }
    if (alive) throw Error(`helper ${pid} outlived the app`);
  }
}

try {
  await run("pnpm", ["run", "bundle", "--debug", "--config", "src-tauri/proof.json"], {
    APPLE_SIGNING_IDENTITY: "-",
    GATEKEEPER_SIGNING_IDENTITY: identity,
    CARGO_NET_OFFLINE: "true",
  });
  const launch = (mode, folder) =>
    run(join(contents, "MacOS/gatekeeper-app"), ["-ApplePersistenceIgnoreState", "YES"], {
      GATEKEEPER_TEST_ROOT: state,
      GATEKEEPER_TEST_WIDTH: "1000",
      GATEKEEPER_TEST_MODEL: mode,
      GATEKEEPER_TEST_KEV: folder,
    });
  const scored = [`sandboxed=${signed}`, "verified the scorer through the app"];
  check(await launch("kev", source), [
    "verified no transfer before Download",
    ...scored,
    "verified removal of the files and the process",
  ]);
  check(await launch("kev-offline", empty), [...scored, "verified a restart from the installed"]);
  console.log(`Kev proof passed. Data folder: ${state}`);
} catch (error) {
  console.error(`Kev proof failed. ${error.message}\nData folder: ${state}`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
}
