#!/usr/bin/env node
// Outside the primary checkout, an agent session must never take the shared broker nor touch the
// shared ~/.gatekeeper, so it gets its own database, token and port in its checkout.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  // Stable, so a checkout's sessions share one broker like the primary's, and never 9999. When
  // something else holds it, the server runs MCP-only and takes it once freed, as on 9999.
  const hash = createHash("sha256").update(root).digest().readUInt16BE(0);
  // Inherited from a dev server, it would make this server take over the shared broker's relay.
  delete env.GATEKEEPER_BROKER_SOCKET;
  Object.assign(env, {
    GATEKEEPER_DB: join(root, ".gatekeeper", "requests.db"),
    // No plugin pairs with this broker, so the token need not outlive the process.
    GATEKEEPER_TOKEN: randomBytes(32).toString("base64url"),
    GATEKEEPER_BROKER_PORT: String(10000 + (hash % 10000)),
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
