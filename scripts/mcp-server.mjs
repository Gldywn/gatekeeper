#!/usr/bin/env node
// Outside the primary checkout, an agent session must never take the shared broker nor touch the
// shared ~/.gatekeeper, so it gets its own database and token in its checkout, and no broker.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { primaryRoot } from "./servers.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let primary = false;
try {
  // A linked worktree's .git is a file, so no inherited GIT_DIR can pass it off as the primary.
  primary = primaryRoot(root) === root && statSync(join(root, ".git")).isDirectory();
} catch {}

const env = { ...process.env };
if (!primary) {
  // Inherited from a dev server, a build older than `off` would take over the shared broker's relay.
  delete env.GATEKEEPER_BROKER_SOCKET;
  Object.assign(env, {
    GATEKEEPER_DB: join(root, ".gatekeeper", "requests.db"),
    // Keeps the server off the shared token file; with no broker, nothing ever uses it.
    GATEKEEPER_TOKEN: randomBytes(32).toString("base64url"),
    // The plugin only talks to 9999, so a broker here would serve nobody and keep a pairing
    // page open for the whole session.
    GATEKEEPER_BROKER_PORT: "off",
    // A desktop alert would announce a request the human's plugin cannot see.
    GATEKEEPER_NOTIFY: "off",
  });
}

// A child run by a relative path, not an import: servers.mjs (pnpm dev, dev:link) finds a
// checkout's server by that command line, which must read `node <script>` as the harness's did
// (a Node path with a space would split it otherwise).
const child = spawn(process.execPath, [join("packages", "server", "dist", "index.js")], {
  argv0: "node",
  cwd: root,
  env,
  stdio: "inherit",
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => child.kill(sig));
}
child.on("error", (err) => {
  console.error(`[gatekeeper] could not start the server: ${err.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
