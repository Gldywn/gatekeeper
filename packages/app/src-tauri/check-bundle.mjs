import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
const paths = [resolve(base, "../../.."), homedir(), dirname(process.execPath)];
if (process.env.GATEKEEPER_BUILD_NODE) paths.push(dirname(process.env.GATEKEEPER_BUILD_NODE));
for (const file of readdirSync(contents, { recursive: true })) {
  const path = join(contents, file);
  if (!statSync(path).isFile()) continue;
  const bytes = readFileSync(path);
  for (const prefix of paths) assert(!bytes.includes(`${prefix}/`), `Build path in ${file}`);
}

const version = execFileSync(
  "plutil",
  ["-extract", "CFBundleShortVersionString", "raw", join(contents, "Info.plist")],
  { encoding: "utf8" },
).trim();
const root = mkdtempSync("/private/tmp/gk-");
const child = spawn(service, [], {
  cwd: root,
  env: { HOME: root, NODE_OPTIONS: "--invalid-option" },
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
  // Ad hoc signatures have no Team ID, so a hardened process cannot load the addon.
  const copy = join(root, "gatekeeper-service");
  copyFileSync(service, copy);
  execFileSync("bash", [resolve(base, "../scripts/sign-service.sh"), copy, "--check-copy"], {
    stdio: "inherit",
  });
} finally {
  control.destroy();
  await exit;
  rmSync(root, { recursive: true });
}
