import { KeyObject, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Database from "better-sqlite3";
import { registerEngines } from "../../sql/src/engine.js";
import { pgEngine } from "../../sql/src/pg/engine.js";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { AccessRegistry } from "./access.js";
import { type Launch, nativeHost, serveAdmin } from "./admin.js";
import { Ask } from "./ask/ask.js";
import * as config from "./config.js";
import { requirePrivateDir } from "./private.js";
import { askTarget, createTemporaryTables, expireMetadata, invalidate } from "./queue.js";
import { ServiceSessions } from "./sessions.js";
import { listenSocket } from "./socket.js";
import {
  announce,
  checkStoreFile,
  migrate,
  queueTransaction,
  type StoreContext,
} from "./store/db.js";
import { sweep } from "./store/requests.js";
import { heartbeatSession, markSessionLeft, upsertSession } from "./store/sessions.js";
import { instructions, registerTools } from "./tools.js";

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

export function appSessions(
  ctx: StoreContext,
  version: string,
  { ready, agents }: Pick<ReturnType<typeof nativeHost>, "ready" | "agents">,
) {
  const present = new Map<string, () => boolean>();
  const sessions = new ServiceSessions((registrationId, ask) => {
    const binding = () => {
      const agent = agents.get(registrationId);
      return ask && agent && askTarget(ctx, registrationId, ask, agent.harness);
    };
    const original = ask && binding();
    if (
      ask
        ? !original
        : !ctx.db
            .prepare("SELECT 1 FROM registrations WHERE id=? AND channel='relay'")
            .get(registrationId)
    )
      return;
    // A conversation keeps its session, so that an agent started again can read the requests of
    // the one before it.
    const kept = ask
      ? (ctx.db
          .prepare("SELECT session_id FROM sessions WHERE conversation_id=?")
          .pluck()
          .get(ask.conversationId) as string | undefined)
      : undefined;
    if (kept && sessions.registrationFor(kept)) return;
    const sessionId = kept ?? `sess_${randomUUID()}`;
    const server = new McpServer(
      { name: "gatekeeper-app", version },
      // Well above the largest valid call, 50 permission changes or about 300 values.
      { instructions: ask ? undefined : instructions, maxToolInputElements: 1000 },
    );
    const authorized = () => {
      if (sessions.registrationFor(sessionId) !== registrationId) return false;
      if (!ask) return true;
      const active = binding();
      return !!active && !!original && active.database_activation === original.database_activation;
    };
    server.server.oninitialized = () => {
      const client = server.server.getClientVersion();
      if (!client || present.has(sessionId) || !authorized()) return;
      try {
        // Audit Trail and exports read the session name for every decision in the conversation.
        const agent = agents.get(registrationId);
        upsertSession(ctx, {
          sessionId,
          harness: agent?.harness,
          project: kept ? undefined : agent?.project,
          harnessVersion: client.version,
        });
        if (ask) {
          ctx.db
            .prepare("UPDATE sessions SET conversation_id=? WHERE session_id=?")
            .run(ask.conversationId, sessionId);
          ctx.db
            .prepare("INSERT INTO session_targets(session_id,generation) VALUES (?,?)")
            .run(sessionId, ask.generation);
        }
        present.set(sessionId, authorized);
        announce(ctx);
      } catch {
        void server.close();
      }
    };
    server.server.onclose = () => {
      if (!present.delete(sessionId)) return;
      try {
        markSessionLeft(ctx, sessionId);
        ctx.db.prepare("DELETE FROM database_notices WHERE session_id=?").run(sessionId);
        ctx.db.prepare("DELETE FROM session_targets WHERE session_id=?").run(sessionId);
        expireMetadata(ctx);
        ctx.db.prepare("DELETE FROM metadata WHERE session_id=?").run(sessionId);
        announce(ctx);
      } catch {
        console.error("[gatekeeper] session heartbeat failed");
      }
    };
    const finalize = registerTools(
      server,
      ctx,
      sessionId,
      registrationId,
      () => ready() && present.has(sessionId) && authorized(),
      ask,
    );
    return { server, sessionId, finalize };
  }, ready);
  let nextHeartbeat = ctx.now() + config.SESSION_HEARTBEAT_MS;
  function resume() {
    const now = ctx.now();
    try {
      queueTransaction(ctx, () => {
        // Refresh live sessions before retention runs after a long sleep.
        if (now >= nextHeartbeat) {
          // Presence alone is no news for the host.
          for (const [id, active] of present)
            if (active()) ctx.written += heartbeatSession(ctx, id);
        }
        sweep(ctx);
      });
      if (now >= nextHeartbeat) nextHeartbeat = now + config.SESSION_HEARTBEAT_MS;
      announce(ctx);
    } catch {
      console.error("[gatekeeper] sweep failed");
    }
  }
  return { sessions, resume };
}

export async function startAppService(options: {
  stateDir: string;
  socketDir: string;
  key: KeyObject;
  version: string;
  control: Duplex;
  launch: Launch;
  /** Seals the text of the conversations. It opens no result. */
  askKey: Buffer;
  queueBusy?: () => void;
}) {
  const { stateDir, socketDir, key, version, control } = options;
  if (!(control instanceof Duplex) || controls.has(control))
    throw new Error("Private channel required.");
  controls.add(control);
  let ctx: StoreContext | undefined;
  let listener: Awaited<ReturnType<typeof listenSocket>> | undefined;
  let admin: Promise<void> | undefined;
  let app: ReturnType<typeof appSessions> | undefined;
  let ask: Ask | undefined;
  let tick: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let lost = false;

  async function stop() {
    lost = true;
    clearInterval(timer);
    if (tick) process.off("SIGCONT", tick);
    unsubscribe?.();
    control.off("end", disconnected);
    control.off("finish", disconnected);
    control.off("close", disconnected);
    const closed = finished(control, { cleanup: true }).catch(() => {});
    control.destroy();
    try {
      const results = await Promise.allSettled([
        closed,
        admin,
        listener?.close(),
        ask?.close(),
        app?.sessions.disconnect(),
      ]);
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
  try {
    if (!control.readable || !control.writable) throw new Error("Channel closed.");
    if (
      !(key instanceof KeyObject) ||
      key.type !== "private" ||
      key.asymmetricKeyType !== "ed25519"
    )
      throw new Error("Private signing key required.");
    if (options.askKey.length !== 32) throw new Error("Conversation key required.");
    for (const dir of [stateDir, socketDir]) {
      if (!isAbsolute(dir) || realpathSync(dir) !== dir) throw new Error("Absolute path required.");
      requirePrivateDir(dir);
    }

    const path = databasePath(stateDir);
    checkStoreFile(path);
    // createContext can throw during a pragma before returning the handle we must close.
    const store: StoreContext = {
      db: new Database(path),
      now: Date.now,
      waiters: new Set(),
      decisionPending: false,
      written: 0,
      ttl: config.PROPOSAL_TTL_MS,
      resultTtl: config.RESULT_TTL_MS,
      retention: config.RETENTION_MS,
      rosterIdleTtl: config.ROSTER_IDLE_TTL_MS,
      maxPending: config.MAX_PENDING_PER_SESSION,
    };
    ctx = store;
    // Keep ownership even when a second launch uses a different socket directory.
    const timeout = store.db.pragma("busy_timeout", { simple: true });
    store.db.pragma("busy_timeout = 0");
    store.db.pragma("locking_mode = EXCLUSIVE");
    store.db.pragma("foreign_keys = ON");
    store.db.pragma("secure_delete = ON");
    const accesses = queueTransaction(store, () => {
      store.db.pragma(`busy_timeout = ${timeout}`);
      migrate(store.db);
      const registry = new AccessRegistry(store.db, (remove) =>
        queueTransaction(store, () => {
          remove();
          invalidate(store, "revoke");
        }),
      );
      createTemporaryTables(store);
      // Only history needs attribution after a restart.
      store.db.exec(
        "DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM requests WHERE requests.session_id = sessions.session_id)",
      );
      store.db.prepare("UPDATE sessions SET left_at = ? WHERE left_at IS NULL").run(store.now());
      sweep(store);
      return registry;
    });
    // Only once migrate accepted the file: the switch rewrites its header.
    store.db.pragma("journal_mode = WAL");

    const parser = await loadPgParser();
    registerEngines({ postgresql: pgEngine });
    const host = nativeHost(store, control, options.launch, parser);
    app = appSessions(store, version, host);
    const { sessions, resume } = app;
    unsubscribe = accesses.onChange((id) => void sessions.disconnect(id));
    const socketPath = join(socketDir, "relay.sock");
    listener = await listenSocket(sessions, socketPath, accesses, key);
    if (lost || !control.readable || !control.writable) throw new Error("Channel closed.");
    const turns = new Ask(store, host.ready, sessions, options.askKey, stateDir);
    ask = turns;
    admin = serveAdmin(host, control, sessions, accesses, turns);
    void admin.catch(disconnected);
    tick = () => {
      resume();
      turns.wake();
    };
    process.on("SIGCONT", tick);
    timer = setInterval(tick, config.SWEEP_INTERVAL_MS).unref();
    const lastActivation =
      store.db.prepare("SELECT activation FROM last_activation").pluck().get() ?? null;
    return { socketPath, close, lastActivation };
  } catch (error) {
    if (
      error instanceof Database.SqliteError &&
      ["SQLITE_BUSY", "SQLITE_LOCKED"].includes(error.code)
    )
      options.queueBusy?.();
    await close();
    throw error;
  }
}
