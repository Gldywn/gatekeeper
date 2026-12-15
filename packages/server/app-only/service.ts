import { KeyObject, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Duplex } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SESSION_HEARTBEAT_MS, SWEEP_INTERVAL_MS } from "../src/config.js";
import { createContext, migrate, queueTransaction, type StoreContext } from "../src/store/db.js";
import { sweep } from "../src/store/requests.js";
import {
  heartbeatSession,
  markSessionLeft,
  setSessionLabel,
  upsertSession,
} from "../src/store/sessions.js";
import { AccessRegistry } from "./access.js";
import { requirePrivateDir } from "./private.js";
import { ServiceSessions } from "./sessions.js";
import { listenSocket } from "./socket.js";

const controls = new WeakSet<Duplex>();

function databasePath(dir: string) {
  const path = join(dir, "app.sqlite");
  // SQLite also opens these files when recovering from a crash.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!file) {
      if (!suffix) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    } else if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      file.mode & 0o077
    ) {
      throw new Error("Private database required.");
    }
  }
  return path;
}

function appSessions(ctx: StoreContext, version: string) {
  const present = new Map<string, () => boolean>();
  const sessions = new ServiceSessions((active, registrationId) => {
    const sessionId = `sess_${randomUUID()}`;
    const server = new McpServer(
      { name: "gatekeeper-app", version },
      { instructions: "Call set_session_label to describe your task in a few words." },
    );
    const authorized = () => sessions.registrationFor(sessionId) === registrationId && active();
    server.server.oninitialized = () => {
      const client = server.server.getClientVersion();
      if (!client || present.has(sessionId) || !authorized()) return;
      try {
        upsertSession(ctx, { sessionId, harness: client.name, harnessVersion: client.version });
        present.set(sessionId, authorized);
      } catch {
        void server.close();
      }
    };
    server.server.onclose = () => {
      if (!present.delete(sessionId)) return;
      try {
        markSessionLeft(ctx, sessionId);
      } catch {
        console.error("[gatekeeper] session heartbeat failed");
      }
    };
    server.registerTool(
      "set_session_label",
      {
        description: "Label this session. Leave out personal data, secrets and connection details.",
        inputSchema: { label: z.string().trim().min(1).max(200) },
      },
      async ({ label }) => {
        if (present.has(sessionId) && authorized()) {
          try {
            setSessionLabel(ctx, sessionId, label);
            return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
          } catch {
            console.error("[gatekeeper] session label failed");
          }
        }
        return { isError: true, content: [{ type: "text", text: "Session unavailable." }] };
      },
    );
    return { server, sessionId };
  });
  let nextHeartbeat = ctx.now() + SESSION_HEARTBEAT_MS;
  function resume() {
    const now = ctx.now();
    try {
      queueTransaction(ctx, () => {
        // Refresh live sessions before retention runs after a long sleep.
        if (now >= nextHeartbeat) {
          for (const [id, active] of present) if (active()) heartbeatSession(ctx, id);
        }
        sweep(ctx);
      });
      if (now >= nextHeartbeat) nextHeartbeat = now + SESSION_HEARTBEAT_MS;
    } catch {
      console.error("[gatekeeper] sweep failed");
    }
  }
  return { sessions, resume };
}

export async function startAppService({
  stateDir,
  socketDir,
  key,
  version,
  control,
}: {
  stateDir: string;
  socketDir: string;
  key: KeyObject;
  version: string;
  control: Duplex;
}) {
  if (!(control instanceof Duplex) || controls.has(control))
    throw new Error("Private channel required.");
  controls.add(control);
  let ctx: StoreContext | undefined;
  let listener: Awaited<ReturnType<typeof listenSocket>> | undefined;
  let app: ReturnType<typeof appSessions> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let lost = false;

  async function stop() {
    lost = true;
    clearInterval(timer);
    if (app) process.off("SIGCONT", app.resume);
    unsubscribe?.();
    control.off("end", disconnected);
    control.off("finish", disconnected);
    control.off("close", disconnected);
    control.destroy();
    try {
      const results = await Promise.allSettled([listener?.close(), app?.sessions.disconnect()]);
      if (ctx) for (const wake of ctx.waiters) wake();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      control.off("error", disconnected);
      ctx?.db.close();
    }
  }
  function close() {
    closing ??= stop();
    return closing;
  }
  function disconnected() {
    lost = true;
    if (listener) void close().catch(() => console.error("[gatekeeper] shutdown failed"));
  }
  control.once("error", disconnected);
  control.once("end", disconnected);
  control.once("finish", disconnected);
  control.once("close", disconnected);
  control.resume();
  try {
    if (!control.readable || !control.writable) throw new Error("Channel closed.");
    if (
      !(key instanceof KeyObject) ||
      key.type !== "private" ||
      key.asymmetricKeyType !== "ed25519"
    )
      throw new Error("Private signing key required.");
    for (const dir of [stateDir, socketDir]) {
      if (!isAbsolute(dir) || realpathSync(dir) !== dir) throw new Error("Absolute path required.");
      requirePrivateDir(dir);
    }

    const store = createContext({ path: databasePath(stateDir) });
    ctx = store;
    // Keep ownership even when a second launch uses a different socket directory.
    store.db.pragma("busy_timeout = 0");
    store.db.pragma("locking_mode = EXCLUSIVE");
    const accesses = queueTransaction(store, () => {
      migrate(store.db);
      const registry = new AccessRegistry(store.db);
      // Only history needs attribution after a restart.
      store.db.exec(
        "DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM requests WHERE requests.session_id = sessions.session_id)",
      );
      store.db.prepare("UPDATE sessions SET left_at = ? WHERE left_at IS NULL").run(store.now());
      sweep(store);
      return registry;
    });

    app = appSessions(store, version);
    const { sessions, resume } = app;
    unsubscribe = accesses.onChange((id) => void sessions.disconnect(id));
    const socketPath = join(socketDir, "relay.sock");
    listener = await listenSocket(sessions, socketPath, accesses, key);
    if (lost || !control.readable || !control.writable) throw new Error("Channel closed.");
    process.on("SIGCONT", resume);
    timer = setInterval(resume, SWEEP_INTERVAL_MS).unref();
    return { ctx: store, accesses, sessions, socketPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}
