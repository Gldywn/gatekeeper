import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const image = "postgres:16-alpine";
const root = resolve(import.meta.dirname, "..");
const app = resolve(root, "packages/app");
const contents = resolve(app, "src-tauri/target/debug/bundle/macos/Gatekeeper.app/Contents");
const id = randomUUID();
const state = resolve(root, ".scratch/state", id);
const { HOME, PATH, USER } = process.env;
const env = { HOME, PATH, USER, TMPDIR: state };
const execute = promisify(execFile);
const exec = async (command, ...args) =>
  (await execute(command, args, { env, timeout: 15000, killSignal: "SIGKILL" })).stdout.trim();
const docker = (...args) => exec("docker", ...args);

let failure;
let started = false;
let group;
function stop(reason) {
  failure ??= reason;
  // The bundle command starts pnpm, Cargo and compilers. Stop the whole private group.
  if (group) {
    try {
      process.kill(-group, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") console.error(error.message);
    } finally {
      group = undefined;
    }
  }
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(signal));
process.stdout.on("error", (error) => stop(error.message));
const timer = setTimeout(() => stop("Timed out"), 10 * 60_000);

async function run(command, args, variables) {
  if (failure) throw Error(failure);
  const child = spawn(command, args, {
    cwd: app,
    env: { ...env, ...variables },
    detached: true,
    stdio: ["ignore", variables.GATEKEEPER_TEST_ROOT ? "pipe" : "inherit", "inherit"],
  });
  group = child.pid;
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  const [code, signal] = await once(child, "close");
  // Keep the group on failure so stop() also reaches children that outlived their parent.
  if (code !== 0) throw Error(`${command} exited with ${signal ?? code}`);
  group = undefined;
  return output;
}

function removeStaleSockets() {
  // The host can die before it prints the socket path. It writes its installation ID first.
  const file = resolve(state, "installation");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const sockets = `/private/tmp/gk-${readFileSync(file, "utf8").replaceAll("-", "")}`;
  if (!/^\/private\/tmp\/gk-[0-9a-f]{32}$/.test(sockets)) return;
  const dir = lstatSync(sockets, { throwIfNoEntry: false });
  if (!dir?.isDirectory() || dir.uid !== process.getuid()) return;
  for (const entry of readdirSync(sockets, { withFileTypes: true })) {
    if (entry.isSocket()) unlinkSync(resolve(sockets, entry.name));
  }
  rmdirSync(sockets);
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port >= 10240 && port !== 54329 ? port : freePort();
}

async function pass() {
  if (process.argv.length !== 2) throw Error("native-pass takes no arguments.");
  for (const dir of [resolve(root, ".scratch"), resolve(root, ".scratch/state")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) throw Error("Expected a local state directory.");
  }
  mkdirSync(state, { mode: 0o700 });
  if (!(await docker("image", "ls", "--quiet", image)))
    throw Error(`Missing local image ${image}.`);
  const runId = await exec("date", "+%Y%m%d-%H%M%S");
  const name = `gatekeeper-test-${runId}-${id.slice(0, 8)}`;
  const port = await freePort();
  if (failure) throw Error(failure);
  console.log(`${name} on 127.0.0.1:${port}`);
  started = true;
  await docker(
    "run",
    "--pull",
    "never",
    "--rm",
    "--detach",
    // Keep PostgreSQL out of PID 1 so the timeout can force it to exit.
    "--init",
    "--name",
    name,
    "--label",
    `native-pass=${id}`,
    "-p",
    `127.0.0.1:${port}:5432`,
    "-e",
    "POSTGRES_USER=gatekeeper_test",
    "-e",
    "POSTGRES_DB=gatekeeper_test",
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    // PostgreSQL must stop even if the runner receives SIGKILL.
    "--entrypoint",
    "timeout",
    image,
    "-s",
    "INT",
    "-k",
    "10",
    "900",
    "docker-entrypoint.sh",
    "postgres",
  );
  // The image starts a temporary server on a Unix socket during initialization.
  for (let attempt = 0; ; attempt++) {
    if (failure) throw Error(failure);
    try {
      await docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "gatekeeper_test");
      break;
    } catch (error) {
      if (attempt >= 30) throw error;
      await sleep(500);
    }
  }
  await run("pnpm", ["run", "bundle", "--debug", "--config", "src-tauri/proof.json"], {
    APPLE_SIGNING_IDENTITY: "-",
    GATEKEEPER_SIGNING_IDENTITY: "-",
    CARGO_NET_OFFLINE: "true",
  });
  const plist = (key) => exec("plutil", "-extract", key, "raw", resolve(contents, "Info.plist"));
  if ((await plist("CFBundleIdentifier")) !== "dev.trygatekeeper.proof")
    throw Error("Expected the proof bundle.");
  console.log(
    "Timing shows ms to the first settled frame and WebKit frame callbacks in the next second. Compare with dashboard alone.",
  );
  const output = await run(
    resolve(contents, "MacOS", await plist("CFBundleExecutable")),
    ["-ApplePersistenceIgnoreState", "YES"],
    {
      GATEKEEPER_TEST_ROOT: state,
      GATEKEEPER_TEST_WIDTH: "1000",
      GATEKEEPER_TEST_PG_PORT: String(port),
    },
  );
  for (const name of ["Settings", "Connection", "Confirmation", "Drafts", "Results", "Hold"]) {
    if (!output.includes(`captured ${name} focused=true`))
      throw Error(`Missing focused capture of ${name}.`);
  }
  for (const name of [
    "dashboard",
    "settings-open",
    "settings-close",
    "confirm-open",
    "confirm-close",
    "results-open",
    "results-close",
  ]) {
    if (!output.includes(`timing ${name} `)) throw Error(`Missing timing for ${name}.`);
  }
  const sockets = output.match(/^service pid=\d+ protocol=1 sockets=(.+)$/m)?.[1];
  if (
    !output.includes("verified one approved read through relay") ||
    !output.includes("verified saved user, next selection and change request") ||
    !output.includes("verified committed update through relay") ||
    !/^sample pid=\d+ closed=exit status: 0$/m.test(output) ||
    !sockets ||
    existsSync(sockets)
  )
    throw Error("The read proof or shutdown did not finish.");
}

try {
  await pass();
} catch (error) {
  stop(error.message);
} finally {
  try {
    // A signal can arrive after Docker creates the container but before it returns its ID.
    const container = started && (await docker("ps", "-aq", "--filter", `label=native-pass=${id}`));
    if (container) await docker("rm", "--force", container);
  } catch (error) {
    failure ??= error.message;
  }
  if (failure && started) {
    try {
      removeStaleSockets();
    } catch (error) {
      console.error(error.message);
    }
  }
  clearTimeout(timer);
}
if (failure) {
  console.error(`Native pass failed. ${failure}`);
  process.exitCode = 1;
} else {
  console.log("Native read proof passed.");
}
