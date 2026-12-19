import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const base = import.meta.dirname;
const contents = resolve(base, "target/release/bundle/macos/Gatekeeper.app/Contents");
const service = join(contents, "MacOS/gatekeeper-service");
const signing = resolve(base, "../scripts/sign-service.sh");
const mode = process.argv[2];
assert(mode === "--signed" || mode === "--ad-hoc", "Choose --signed or --ad-hoc");
if (mode === "--signed") {
  execFileSync("bash", [signing, service, "--verify-release"], { stdio: "inherit" });
} else {
  for (const binary of [service, join(contents, "Frameworks/better_sqlite3.node")]) {
    const signature = spawnSync("codesign", ["-dvv", binary], { encoding: "utf8" });
    assert.equal(signature.status, 0);
    assert.match(signature.stderr, /^Signature=adhoc$/m);
    if (binary === service) assert.doesNotMatch(signature.stderr, /flags=.*\bruntime\b/);
  }
}
const plist = (key) =>
  execFileSync("plutil", ["-extract", key, "raw", join(contents, "Info.plist")], {
    encoding: "utf8",
  }).trim();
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

const version = plist("CFBundleShortVersionString");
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
  const input = { launch, stateDir: root, socketDir: root, seed: [...randomBytes(32)], version };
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
  // Ad hoc signatures have no Team ID, so a hardened process cannot load the addon.
  if (mode === "--ad-hoc") {
    const copy = join(root, "gatekeeper-service");
    copyFileSync(service, copy);
    execFileSync("bash", [signing, copy, "--check-copy"], { stdio: "inherit" });
  }
} finally {
  control.destroy();
  await exit;
  rmSync(root, { recursive: true });
}
