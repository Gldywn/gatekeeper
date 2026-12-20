import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import type { StoreOptions } from "./types.js";

export const OPEN_STATES = "('pending','leased','executing')";
// A newer writer may store an opaque scope. An id or lease alone must not
// make that row available to readers that only understand text and NULL.
export const LEGACY_SCOPE = "typeof(connection) IN ('text', 'null')";

// The state every module function shares: the one database handle, the injectable
// clock, and the resolved TTL/backpressure knobs. The facade builds it once and
// threads it through each per-aggregate function.
export interface StoreContext {
  db: Database.Database;
  waiters: Set<() => void>;
  decisionPending: boolean;
  now: () => number;
  /** How long a pending proposal lives before it self-expires. */
  ttl: number;
  /** Cap on un-terminal proposals per session (backpressure). */
  maxPending: number;
  /** How long an approved result is retained before its rows are stripped. */
  resultTtl: number;
  /** How long technical audit events and unreferenced inactive sessions are kept. */
  retention: number;
  /** How long a session may be idle before the roster stops listing it. */
  rosterIdleTtl: number;
}

export function createContext(options: StoreOptions = {}): StoreContext {
  const db = new Database(options.path ?? ":memory:");
  db.pragma("foreign_keys = ON");
  // The sweep strips delivered rows; overwrite what it frees instead of leaving it readable in
  // the file. Best effort: WAL frames, snapshots and backups keep what they already hold.
  db.pragma("secure_delete = ON");
  // WAL is only meaningful for on-disk databases.
  if (options.path && options.path !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  // Multiple gatekeeper processes share one DB file; wait for the write lock
  // instead of failing immediately with SQLITE_BUSY.
  db.pragma("busy_timeout = 5000");
  return {
    db,
    waiters: new Set(),
    decisionPending: false,
    now: options.now ?? Date.now,
    ttl: options.proposalTtlMs ?? 15 * 60_000,
    maxPending: options.maxPendingPerSession ?? 32,
    resultTtl: options.resultTtlMs ?? 10 * 60_000,
    retention: options.retentionMs ?? 24 * 60 * 60_000,
    rosterIdleTtl: options.rosterIdleTtlMs ?? 30 * 60_000,
  };
}

export function notifyDecision(ctx: StoreContext): void {
  ctx.decisionPending = ctx.db.inTransaction;
  if (ctx.decisionPending) return;
  for (const wake of ctx.waiters) wake();
}

// A nested transaction releases a savepoint. Only the outer commit makes its
// decisions visible, and a rollback must discard just that transaction's signal.
export function queueTransaction<T>(ctx: StoreContext, fn: () => T): T {
  const pending = ctx.decisionPending;
  let result: T;
  try {
    result = ctx.db.transaction(fn).immediate();
  } catch (error) {
    ctx.decisionPending = pending;
    throw error;
  }
  if (ctx.decisionPending) notifyDecision(ctx);
  return result;
}

export function migrate(db: Database.Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        sql TEXT NOT NULL,
        intent TEXT,
        idempotency_key TEXT,
        state TEXT NOT NULL,
        lease_id TEXT,
        lease_expires_at INTEGER,
        plugin_id TEXT,
        decided_at INTEGER,
        result_json TEXT,
        policy_json TEXT,
        expires_at INTEGER NOT NULL,
        connection TEXT,
        alert_stage INTEGER NOT NULL DEFAULT 1,
        row_count INTEGER,
        affected_rows INTEGER,
        attempt_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_requests_state ON requests(state, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_idem
        ON requests(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        event TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        session_id TEXT,
        plugin_id TEXT,
        sql_digest TEXT,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_request ON audit(request_id, id);

      CREATE TABLE IF NOT EXISTS connection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        snapshot_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS db_schema (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code TEXT,
        expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        paired_at INTEGER,
        budget REAL NOT NULL DEFAULT 0,
        budget_at INTEGER NOT NULL DEFAULT 0,
        seen_at INTEGER
      );

      -- The one host allowed to claim and execute, never deleted: generation only grows.
      CREATE TABLE IF NOT EXISTS host_lease (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL,
        name TEXT,
        generation INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_alert_at INTEGER NOT NULL DEFAULT 0,
        auto_seen_at INTEGER NOT NULL DEFAULT 0,
        auto_scope TEXT,
        last_remind_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        harness TEXT,
        harness_version TEXT,
        project TEXT,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        last_active INTEGER,
        connection TEXT,
        left_at INTEGER,
        session_label TEXT
      );

      -- The rows of an approved result, sealed by the plugin with a key the server never holds.
      -- Written with the decision, read only by the plugin, never by an MCP tool or the sweep.
      CREATE TABLE IF NOT EXISTS results (
        request_id TEXT PRIMARY KEY REFERENCES requests(id),
        payload BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  // Add columns introduced after the first release to pre-existing databases.
  for (const alter of [
    "ALTER TABLE requests ADD COLUMN connection TEXT",
    // An approved result's counts beside it, so the activity view never parses its rows.
    // row_count is -1 when the host cut the rows and the total is unknown: never sum it.
    "ALTER TABLE requests ADD COLUMN row_count INTEGER",
    "ALTER TABLE requests ADD COLUMN affected_rows INTEGER",
    "ALTER TABLE sessions ADD COLUMN last_active INTEGER",
    "ALTER TABLE sessions ADD COLUMN connection TEXT",
    "ALTER TABLE sessions ADD COLUMN left_at INTEGER",
    // 0: the alert waits for the plugin, 1: alerted, 2: reminded. Rows inserted by an older
    // server, which alerts at submission, read as alerted.
    "ALTER TABLE requests ADD COLUMN alert_stage INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE alerts ADD COLUMN auto_seen_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE alerts ADD COLUMN auto_scope TEXT",
    "ALTER TABLE alerts ADD COLUMN last_remind_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE requests ADD COLUMN attempt_id TEXT",
    "ALTER TABLE pairing ADD COLUMN seen_at INTEGER",
    // A fresh DB is already session_label, so this throws and is swallowed;
    // an existing DB still on session_intent is renamed in place.
    "ALTER TABLE sessions RENAME COLUMN session_intent TO session_label",
  ]) {
    try {
      db.exec(alter);
    } catch (err) {
      // Only "already migrated" is expected. Anything else (a lock held past the busy timeout, a
      // full disk) would leave this process on a schema its queries need: fail at startup.
      if (!/duplicate column name|no such column/.test(String((err as Error).message))) throw err;
    }
  }
  // Apply after legacy columns have been migrated. The purge index contains only
  // results still holding rows, so each sweep skips the growing retained history.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_requests_activity
      ON requests(connection, decided_at DESC, id DESC) WHERE decided_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_requests_result_purge
      ON requests(state, decided_at) WHERE state = 'approved' AND decided_at IS NOT NULL
        AND result_json GLOB '{"rows":*';
    CREATE INDEX IF NOT EXISTS idx_requests_session ON requests(session_id);
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts);
    CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen);
  `);
  // Request history is kept for good. Servers before 0.3.0 still delete decisions older than a
  // day; on a store a current server has opened, their delete now fails instead.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS requests_keep BEFORE DELETE ON requests
    BEGIN
      SELECT RAISE(ABORT, 'Request history is kept: this Gatekeeper server is outdated, update it.');
    END;
  `);
}

export function token(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

// Store a digest, never the raw SQL, so the audit trail carries no PII.
export function digest(sql: string): string {
  return createHash("sha256").update(sql).digest("hex").slice(0, 16);
}

export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
  );
}
