import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const base = import.meta.dirname;
const app = resolve(base, "target/release/bundle/macos/Gatekeeper.app");
const contents = join(app, "Contents");
const service = join(contents, "MacOS/gatekeeper-service");
const mode = process.argv[2];
assert(mode === "--signed" || mode === "--ad-hoc", "Choose --signed or --ad-hoc");
execFileSync("bash", [resolve(base, "../scripts/sign.sh"), app, "--verify"], { stdio: "inherit" });
const signature = spawnSync("codesign", ["-dv", app], { encoding: "utf8" });
assert.equal(signature.status, 0);
assert.match(
  signature.stderr,
  mode === "--signed" ? /^TeamIdentifier=[A-Z0-9]{10}$/m : /^Signature=adhoc$/m,
);
const plist = (key) =>
  execFileSync("plutil", ["-extract", key, "raw", join(contents, "Info.plist")], {
    encoding: "utf8",
  }).trim();
// The documented DailyPing command writes the main app's standard defaults domain.
assert.equal(plist("CFBundleIdentifier"), "dev.trygatekeeper.desktop");
const minimum = plist("LSMinimumSystemVersion");
const paths = [resolve(base, "../../.."), homedir(), dirname(process.execPath)];
if (process.env.GATEKEEPER_BUILD_NODE) paths.push(dirname(process.env.GATEKEEPER_BUILD_NODE));
for (const file of readdirSync(contents, { recursive: true })) {
  const path = join(contents, file);
  if (!statSync(path).isFile()) continue;
  const bytes = readFileSync(path);
  for (const prefix of paths) assert(!bytes.includes(`${prefix}/`), `Build path in ${file}`);
  if (file.startsWith("MacOS/") || file.startsWith("Frameworks/")) {
    const info = execFileSync("xcrun", ["vtool", "-show-build", path], { encoding: "utf8" });
    const target = info.match(/\bminos (\S+)/)?.[1];
    assert(target && target.localeCompare(minimum, "en", { numeric: true }) <= 0, file);
  }
}

// Local helper sources, ad hoc helpers and cutoffs that flag everything belong to tests only.
// Each neighbour that every build has proves that the search can find such text.
const main = readFileSync(join(contents, "MacOS", plist("CFBundleExecutable")));
const code = readFileSync(service);
for (const [bytes, present, absent] of [
  [main, "kev-4b-139fdd94", "GATEKEEPER_TEST_KEV"],
  [main, 'cdhash H"%@"', "ad hoc helper accepted"],
  [code, "personal_disclosure: 0.57,", "personal_disclosure: 0,"],
]) {
  assert(bytes.includes(present), `Missing ${present}`);
  assert(!bytes.includes(absent), `Test code in the release: ${absent}`);
}

const version = plist("CFBundleShortVersionString");
const pinned = JSON.parse(readFileSync(resolve(base, "../../service/package.json"), "utf8"));
const root = mkdtempSync("/private/tmp/gk-");
const cache = mkdtempSync(join(root, "cache-"));
const child = spawn(service, [], {
  cwd: root,
  env: { HOME: root, NODE_OPTIONS: "--invalid-option", NODE_COMPILE_CACHE: cache },
  stdio: ["pipe", "ignore", "inherit", "pipe"],
  timeout: 15000,
});
const exit = once(child, "exit");
const control = child.stdio[3];
try {
  const launch = {
    installationId: randomUUID(),
    launchNonce: randomUUID(),
    childGeneration: randomUUID(),
  };
  const input = {
    launch,
    stateDir: root,
    socketDir: root,
    seed: [...randomBytes(32)],
    askKey: [...randomBytes(32)],
    version,
  };
  const replies = createInterface({ input: control });
  control.write(`${JSON.stringify(input)}\n`);
  const { value } = await replies[Symbol.asyncIterator]().next();
  assert(value, "Service exited before readiness");
  const ready = JSON.parse(value);
  assert.equal(ready.pid, child.pid);
  assert.deepEqual(ready.launch, launch);
  assert.equal(ready.parser, true);
  assert(statSync(join(root, "relay.sock")).isSocket());
  control.end();
  assert.deepEqual(await exit, [0, null]);
  assert(!existsSync(join(root, "relay.sock")));
  assert(statSync(join(root, "app.sqlite")).size > 0);
  const entries = readdirSync(cache, { recursive: true, withFileTypes: true });
  assert(!entries.some((entry) => entry.isFile()), "Unexpected external compilation cache");

  // For Ask, the same executable speaks to Claude. It holds that whole script and starts no copy of
  // Claude: without the person's own command it can only say who it is.
  const adapter = spawn(service, ["claude-adapter"], {
    cwd: root,
    env: { HOME: root, NODE_OPTIONS: "--invalid-option", CLAUDE_CODE_EXECUTABLE: "/usr/bin/false" },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 15000,
  });
  const left = once(adapter, "exit");
  const hello = { protocolVersion: 1, clientCapabilities: {} };
  adapter.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: hello })}\n`,
  );
  const said = await createInterface({ input: adapter.stdout })[Symbol.asyncIterator]().next();
  adapter.stdin.end();
  assert.deepEqual(await left, [0, null]);
  const name = "@agentclientprotocol/claude-agent-acp";
  assert.equal(JSON.parse(said.value).result.agentInfo.version, pinned.dependencies[name]);
} finally {
  control.destroy();
  await exit;
  rmSync(root, { recursive: true });
}
