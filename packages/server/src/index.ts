#!/usr/bin/env node
// The npm `bin` entry points at the compiled dist/index.js; tsc preserves this
// shebang, so `npx @gldywn/gatekeeper-mcp-server` execs it directly.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBroker } from "./broker.js";
import {
  BROKER_HOST,
  brokerPort,
  brokerSocket,
  dbPath,
  MAX_PENDING_PER_SESSION,
  PROPOSAL_TTL_MS,
  REBIND_INTERVAL_MS,
  REBIND_JITTER_MS,
  RESULT_TTL_MS,
  RETENTION_MS,
  ROSTER_IDLE_TTL_MS,
  SWEEP_INTERVAL_MS,
  tokenPath,
} from "./config.js";
import { createMcpServer } from "./mcp.js";
import { createNotifier } from "./notify.js";
import { openInBrowser, pairingUrl } from "./pairing.js";
import { ringDue } from "./service.js";
import { RequestStore } from "./store.js";

// ~/.gatekeeper holds the capability token and the results DB (with WAL side
// files), so keep the whole directory owner-only rather than chasing per-file
// modes that sqlite recreates.
function ensureSecureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir does not tighten an already-existing directory; enforce it explicitly.
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort on filesystems that do not support chmod
  }
}

function loadOrCreateToken(): string {
  const fromEnv = process.env.GATEKEEPER_TOKEN;
  if (fromEnv) {
    return fromEnv;
  }
  const file = tokenPath();
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    // fall through to create it
  }
  ensureSecureDir(dirname(file));
  const token = randomBytes(32).toString("base64url");
  try {
    // O_EXCL: if a concurrent process created it first, read the winner's token
    // so the broker owner and the plugin agree on the same value.
    writeFileSync(file, token, { mode: 0o600, flag: "wx" });
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return readFileSync(file, "utf8").trim();
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const path = dbPath();
  if (path !== ":memory:") {
    ensureSecureDir(dirname(path));
  }
  const store = new RequestStore({
    path,
    proposalTtlMs: PROPOSAL_TTL_MS,
    maxPendingPerSession: MAX_PENDING_PER_SESSION,
    resultTtlMs: RESULT_TTL_MS,
    retentionMs: RETENTION_MS,
    rosterIdleTtlMs: ROSTER_IDLE_TTL_MS,
  });
  const pluginId = `plugin_${randomBytes(6).toString("hex")}`;
  const token = loadOrCreateToken();
  const notifier = createNotifier();
  // Say at boot whether banners will actually appear, so a grant that was declined once
  // is not discovered as silence weeks later.
  notifier.probe();
  // Only the broker owner knows the pairing URL is its own page: a non-owner's port can be
  // held by any program, and a socket-bound broker serves no URL at all.
  const { server: mcp, sessionId } = createMcpServer(store, notifier, (url) => {
    if (brokerOwner && !socket) openInBrowser(url);
  });

  const broker = createBroker(store, pluginId, token, undefined, undefined, notifier);
  const port = brokerPort();
  // Only a clean close unlinks the socket, so a child that crashed leaves it behind. The
  // launcher's dir is private and tsx starts one child at a time: the file is never live.
  const socket = brokerSocket();
  if (socket) rmSync(socket, { force: true });
  let brokerOwner = false;
  let shuttingDown = false;

  // Only one process can own the broker port; the others run MCP-only and share
  // the same SQLite queue, so a taken port is expected here, not fatal.
  const tryBind = (): Promise<boolean> =>
    new Promise((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code !== "EADDRINUSE") {
          console.error(`[gatekeeper] broker listen error: ${err.message}`);
        }
        resolve(false);
      };
      const onListening = () => {
        broker.off("error", onError);
        resolve(true);
      };
      broker.once("error", onError);
      if (socket) broker.listen(socket, onListening);
      else broker.listen(port, BROKER_HOST, onListening);
    });

  brokerOwner = await tryBind();
  if (brokerOwner) {
    // stdout is the MCP stdio channel, so all logs go to stderr.
    console.error(`[gatekeeper] broker on http://${BROKER_HOST}:${port} (db: ${path})`);
    console.error(`[gatekeeper] pair the plugin with the code at ${pairingUrl()}`);
  } else {
    console.error(
      `[gatekeeper] ${BROKER_HOST}:${port} is owned by another instance; running MCP-only, will take over if it exits`,
    );
  }

  // Failover: a non-owner retries the port on a jittered cadence and takes over
  // if the current owner exits.
  const scheduleRebind = (): void => {
    if (brokerOwner || shuttingDown) {
      return;
    }
    const delay = REBIND_INTERVAL_MS + Math.floor(Math.random() * REBIND_JITTER_MS);
    const timer = setTimeout(() => {
      if (brokerOwner || shuttingDown) {
        return;
      }
      void tryBind().then((won) => {
        brokerOwner = won;
        if (won) {
          console.error(`[gatekeeper] took over the broker on ${BROKER_HOST}:${port}`);
        } else {
          scheduleRebind();
        }
      });
    }, delay);
    timer.unref();
  };
  scheduleRebind();

  // Only the broker owner sweeps, to avoid redundant cross-process writes. It also raises the
  // alerts no submission can: the plugin gone, and the reminder at half a proposal's life.
  const sweep = setInterval(() => {
    if (brokerOwner) {
      // A throw here would exit the process, taking this agent's MCP session down, and the
      // next owner would hit the same failure. submit and claim still report it.
      try {
        store.sweep();
      } catch (err) {
        console.error(
          `[gatekeeper] sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      ringDue(store, notifier);
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();

  // Exit when the MCP client disconnects so we release the broker port.
  const shutdown = () => {
    shuttingDown = true;
    clearInterval(sweep);
    // Record the clean disconnect before closing so the roster shows this agent
    // as gone at once, rather than only after its heartbeat goes stale.
    store.markSessionLeft(sessionId);
    broker.close();
    store.close();
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await mcp.connect(new StdioServerTransport());
  console.error("[gatekeeper] MCP server ready on stdio");
}

main().catch((err) => {
  console.error("[gatekeeper] fatal:", err);
  process.exit(1);
});
