import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createBroker } from "./broker.js";
import {
  BROKER_HOST,
  brokerOff,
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
import { createMcpServer, createPresence } from "./mcp.js";
import { createNotifier, defaultDeps } from "./notify.js";
import { pairingUrl } from "./pairing.js";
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

export async function startRuntime() {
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
  const token = loadOrCreateToken();
  const deps = defaultDeps();
  const notifier = createNotifier(deps);
  // Say at boot whether banners will actually appear, so a grant that was declined once
  // is not discovered as silence weeks later.
  notifier.probe();

  const broker = createBroker(store, token, undefined, undefined, notifier);
  const port = brokerPort();
  const off = brokerOff();
  // Only a clean close unlinks the socket, so a child that crashed leaves it behind. The
  // launcher's dir is private and tsx starts one child at a time: the file is never live.
  const socket = off ? undefined : brokerSocket();
  if (socket) rmSync(socket, { force: true });
  let brokerOwner = false;
  let shuttingDown = false;
  let rebind: NodeJS.Timeout | undefined;

  // Only one process can own the broker port; the others run MCP-only and share
  // the same SQLite queue, so a taken port is expected here, not fatal.
  const tryBind = (): Promise<boolean> =>
    new Promise((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        // A failed bind leaves its callback waiting for a later successful listen.
        broker.off("listening", onListening);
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

  brokerOwner = off ? false : await tryBind();
  if (off) {
    console.error(`[gatekeeper] no broker, running MCP-only (db: ${path})`);
  } else if (brokerOwner) {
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
    rebind = setTimeout(() => {
      if (brokerOwner || shuttingDown) {
        return;
      }
      void tryBind().then((won) => {
        brokerOwner = won;
        if (won) {
          console.error(`[gatekeeper] took over the broker on ${BROKER_HOST}:${port}`);
          upkeep();
        } else {
          scheduleRebind();
        }
      });
    }, delay);
    rebind.unref();
  };
  if (!off) scheduleRebind();

  // Only the broker owner sweeps, to avoid redundant cross-process writes. It also raises the
  // alerts no submission can: the plugin gone, and the reminder at half a proposal's life.
  function upkeep(): void {
    if (!brokerOwner || shuttingDown) return;
    // A throw from a timer would take every session down. Retry on the next tick.
    try {
      store.sweep();
    } catch (err) {
      console.error(
        `[gatekeeper] sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  upkeep();
  process.on("SIGCONT", upkeep);
  const sweep = setInterval(() => {
    upkeep();
    if (brokerOwner) ringDue(store, notifier);
  }, SWEEP_INTERVAL_MS);
  sweep.unref();

  // The launcher closes its sessions before releasing the resources they share.
  const presence = createPresence(store);
  return {
    get brokerOwner() {
      return brokerOwner && !shuttingDown;
    },
    notifyMode: deps.mode,
    createSession: (project?: string | null, isPresent?: () => boolean) =>
      createMcpServer(store, notifier, project, presence, isPresent),
    close({ drain = false } = {}) {
      if (shuttingDown) return;
      shuttingDown = true;
      clearTimeout(rebind);
      clearInterval(sweep);
      process.off("SIGCONT", upkeep);
      if (drain && broker.listening) {
        // A plugin can still be uploading a decision. Allow the evaluator's
        // 12-second deadline to pass, but don't wait forever on a stalled body.
        return new Promise<void>((resolve) => {
          const force = setTimeout(() => broker.closeAllConnections(), 15_000);
          broker.close(() => {
            clearTimeout(force);
            resolve();
          });
        }).finally(() => store.close());
      }
      broker.close();
      store.close();
    },
  };
}
