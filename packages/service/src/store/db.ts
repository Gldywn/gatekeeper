import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import Database from "better-sqlite3";
import { ROSTER_IDLE_TTL_MS } from "../config.js";
import type { StoreOptions } from "./types.js";

export const OPEN_STATES = "('pending','leased','executing')";

// The state every module function shares: the one database handle, the injectable
// clock, and the resolved TTL/backpressure knobs. The facade builds it once and
// threads it through each per-aggregate function.
export interface StoreContext {
  db: Database.Database;
  waiters: Set<() => void>;
  decisionPending: boolean;
  labelRevision?: string;
  now: () => number;
  beforeLeaseSweep?: (now: number) => void;
  /** Lets Ask look for a decision its agents do not know. */
  decided?: () => void;
  /** Tells the host to read again. It never says what changed. */
  ring?: () => void;
  /** Rows written when the host last looked or was last told. */
  written: number;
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
  // Two contexts can share one file here, unlike in the app. Wait for the write lock
  // instead of failing immediately with SQLITE_BUSY.
  db.pragma("busy_timeout = 5000");
  return {
    db,
    waiters: new Set(),
    decisionPending: false,
    written: 0,
    now: options.now ?? Date.now,
    ttl: options.proposalTtlMs ?? 15 * 60_000,
    maxPending: options.maxPendingPerSession ?? 32,
    resultTtl: options.resultTtlMs ?? 10 * 60_000,
    retention: options.retentionMs ?? 24 * 60 * 60_000,
    rosterIdleTtl: ROSTER_IDLE_TTL_MS,
  };
}

export function notifyDecision(ctx: StoreContext): void {
  ctx.decisionPending = ctx.db.inTransaction;
  if (ctx.decisionPending) return;
  for (const wake of ctx.waiters) wake();
  ctx.decided?.();
}

/** Call it after any write the host did not ask for. Its own commands only settle the count. */
export function announce(ctx: StoreContext, ring = ctx.ring): void {
  if (!ctx.db.open) return;
  const written = ctx.db.prepare("SELECT total_changes()").pluck().get() as number;
  if (written !== ctx.written) ring?.();
  ctx.written = written;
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

// The service's own schema, one step per version: PRAGMA user_version counts the steps applied.
// Add a step for each change. Never edit one a release has shipped: its stores already ran it.
const MIGRATIONS = [
  `CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    sql TEXT NOT NULL,
    intent TEXT,
    idempotency_key TEXT,
    state TEXT NOT NULL,
    lease_id TEXT,
    lease_expires_at INTEGER,
    -- The reviewer holding the lease: one service child under one native owner lease.
    lease_holder TEXT,
    decided_at INTEGER,
    result_json TEXT,
    policy_json TEXT,
    expires_at INTEGER NOT NULL,
    -- The destination the request was proposed for, null when no profile matched its target.
    -- request_targets keeps the same binding with its attribution, and a replay checks both.
    profile_id TEXT,
    destination_revision TEXT,
    -- 1 once a grant released the request for review on that destination. Only a released
    -- request can be claimed or appear in the destination's history.
    released INTEGER NOT NULL DEFAULT 0,
    -- 0: the alert waits for the host, 1: alerted, 2: reminded.
    alert_stage INTEGER NOT NULL DEFAULT 1,
    -- An approved result's counts beside it, so the history never parses its rows.
    -- row_count is -1 when the host cut the rows and the total is unknown: never sum it.
    row_count INTEGER,
    affected_rows INTEGER,
    attempt_id TEXT,
    CHECK ((profile_id IS NULL) = (destination_revision IS NULL)),
    CHECK (released = 0 OR (released = 1 AND profile_id IS NOT NULL))
  );
  CREATE INDEX idx_requests_state ON requests(state, created_at);
  CREATE UNIQUE INDEX idx_requests_idem
    ON requests(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX idx_requests_session ON requests(session_id);
  CREATE INDEX idx_open_session ON requests(session_id, id)
    WHERE state IN ('pending','leased','executing');
  CREATE INDEX idx_session_decisions ON requests(session_id, decided_at)
    WHERE decided_at IS NOT NULL;
  CREATE INDEX idx_requests_activity
    ON requests(profile_id, destination_revision, decided_at DESC, id DESC)
    WHERE decided_at IS NOT NULL AND released = 1;
  -- Only results still holding rows, so each sweep skips the growing retained history.
  CREATE INDEX idx_requests_result_purge
    ON requests(state, decided_at) WHERE state = 'approved' AND decided_at IS NOT NULL
      AND result_json GLOB '{"rows":*';
  -- Request history is kept for good, whatever statement tries to delete it.
  CREATE TRIGGER requests_keep BEFORE DELETE ON requests
  BEGIN
    SELECT RAISE(ABORT, 'Request history is kept.');
  END;

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    event TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    session_id TEXT,
    lease_holder TEXT,
    sql_digest TEXT,
    detail TEXT
  );
  CREATE INDEX idx_audit_request ON audit(request_id, id);
  CREATE INDEX idx_audit_ts ON audit(ts);

  CREATE TABLE alerts (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_alert_at INTEGER NOT NULL DEFAULT 0,
    last_remind_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    harness TEXT,
    harness_version TEXT,
    project TEXT,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    last_active INTEGER,
    left_at INTEGER,
    session_label TEXT
  );
  CREATE INDEX idx_sessions_last_seen ON sessions(last_seen);

  -- The rows of an approved result, sealed by the native host with a key the service never
  -- holds. Written with the decision, read only by the host, never by an MCP tool or the sweep.
  CREATE TABLE results (
    request_id TEXT PRIMARY KEY REFERENCES requests(id),
    payload BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE registrations (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL, digest BLOB NOT NULL UNIQUE
  );

  -- Attribution must survive both session EOF and deletion of the registration.
  CREATE TABLE request_targets (
    request_id TEXT PRIMARY KEY REFERENCES requests(id),
    registration_id TEXT NOT NULL,
    target TEXT NOT NULL,
    profile_id TEXT,
    destination_revision TEXT,
    installation_id TEXT,
    generation TEXT,
    CHECK ((profile_id IS NULL) = (destination_revision IS NULL))
  );
  CREATE INDEX idx_target_generation ON request_targets(generation);

  CREATE TABLE grants (
    installation_id TEXT NOT NULL,
    registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL,
    destination_revision TEXT NOT NULL,
    generation TEXT PRIMARY KEY,
    allowed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(installation_id, registration_id, profile_id, destination_revision)
  );

  CREATE TABLE permissions (
    profile_id TEXT NOT NULL,
    destination_revision TEXT NOT NULL,
    revision TEXT NOT NULL,
    marks TEXT NOT NULL,
    PRIMARY KEY (profile_id, destination_revision)
  );
  CREATE TABLE permission_proposals (
    id TEXT PRIMARY KEY,
    generation TEXT NOT NULL REFERENCES grants(generation) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    changes TEXT NOT NULL,
    fingerprint TEXT
  );
  CREATE TABLE recommendations (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    destination_revision TEXT NOT NULL,
    schema_name TEXT NOT NULL,
    table_name TEXT NOT NULL,
    column_name TEXT NOT NULL,
    property TEXT NOT NULL,
    tally INTEGER NOT NULL,
    UNIQUE(profile_id, destination_revision, schema_name, table_name, column_name, property)
  );`,
  `CREATE TABLE feedback_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL,
    harness TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    include_versions INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE feedback_receipts (
    registration_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX feedback_window ON feedback_receipts(registration_id, created_at);`,
  // Kept with each decision so history never reclassifies past SQL with a newer parser.
  `ALTER TABLE requests ADD COLUMN verdict TEXT;
  ALTER TABLE requests ADD COLUMN access TEXT;
  ALTER TABLE requests ADD COLUMN armed_mode TEXT;`,
  `CREATE TABLE schema_hint_closed (profile_id TEXT PRIMARY KEY);`,
  // The person's timeline spans revisions. Keep the cursor and day counts on one index.
  `DROP INDEX idx_requests_activity;
   CREATE INDEX idx_requests_activity ON requests(profile_id, decided_at DESC, id DESC, session_id)
     WHERE decided_at IS NOT NULL AND released = 1;`,
  `CREATE TABLE conversations (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, profile_id TEXT NOT NULL,
    destination_revision TEXT NOT NULL, share_results INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE sessions ADD COLUMN conversation_id TEXT;
  -- Only a dispatched Ask request has a sharing decision.
  ALTER TABLE requests ADD COLUMN withheld INTEGER CHECK(withheld IN (0,1));
  CREATE INDEX idx_ask_errors ON requests(state, decided_at)
    WHERE state='failed' AND withheld=0 AND result_json GLOB '{"databaseMessage":*';`,
  `ALTER TABLE conversations ADD COLUMN title TEXT;
  ALTER TABLE conversations ADD COLUMN active_at INTEGER NOT NULL DEFAULT 0;
  -- The text is sealed with a key the host keeps. A reply without an end is still running.
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    author TEXT NOT NULL CHECK (author IN ('person','agent')),
    created_at INTEGER NOT NULL, payload BLOB NOT NULL, end TEXT
  );
  CREATE INDEX idx_messages ON messages(conversation_id, id);
  CREATE INDEX idx_ask_sessions ON sessions(conversation_id) WHERE conversation_id IS NOT NULL;
  -- Whether the agent knows the outcome. 0: not yet, 1: yes, or no longer, 2: tell it only
  -- what the person decides. Null on a request that no conversation sent.
  ALTER TABLE requests ADD COLUMN told INTEGER CHECK (told IN (0,1,2));
  CREATE INDEX idx_ask_told ON requests(decided_at) WHERE told!=1;`,
  `CREATE TABLE ask_questions (
    profile_id TEXT PRIMARY KEY, destination_revision TEXT NOT NULL,
    fingerprint TEXT NOT NULL, attempted_at INTEGER NOT NULL, payload BLOB
  );`,
  `ALTER TABLE ask_questions RENAME TO old_questions;
  CREATE TABLE ask_questions (
    profile_id TEXT NOT NULL, destination_revision TEXT NOT NULL,
    fingerprint TEXT NOT NULL, attempted_at INTEGER NOT NULL, payload BLOB,
    PRIMARY KEY (profile_id,destination_revision)
  );
  INSERT INTO ask_questions SELECT * FROM old_questions;
  DROP TABLE old_questions;
  DROP INDEX idx_requests_activity;
  CREATE INDEX idx_requests_activity ON requests(profile_id,destination_revision,decided_at DESC,id DESC,session_id)
    WHERE decided_at IS NOT NULL AND released=1;
  CREATE TABLE last_activation (singleton INTEGER PRIMARY KEY CHECK(singleton=1), activation TEXT NOT NULL);
  CREATE TABLE schema_hints (profile_id TEXT NOT NULL, destination_revision TEXT NOT NULL,
    PRIMARY KEY (profile_id,destination_revision));`,
];

export class UnsupportedSchema extends Error {
  constructor(version: number) {
    super(`Unsupported queue schema version ${version}.`);
    this.name = "UnsupportedSchema";
  }
}

// A file these steps did not write is refused, never adapted or replaced: one from before
// schema versions has a schema at version 0, and a newer app may have changed a column's meaning.
function refuseUnknown(version: number, hasSchema: boolean) {
  if (version > MIGRATIONS.length || (version === 0 && hasSchema))
    throw new UnsupportedSchema(version);
}

// Runs before SQLite opens the file for writing, which can already change it: converting the
// journal mode, rolling back a journal or checkpointing a WAL on close. It reads the main file
// only, so the locked check in migrate stays the authority.
export function checkStoreFile(path: string): void {
  const header = Buffer.alloc(105);
  const fd = openSync(path, "r");
  let length: number;
  try {
    length = readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  // A new file is empty, and SQLite itself refuses a file that is not a database.
  if (length < header.length || header.toString("latin1", 0, 16) !== "SQLite format 3\0") return;
  // Page 1 holds sqlite_master: an empty one is a leaf page without cells.
  refuseUnknown(header.readUInt32BE(60), header[100] !== 0x0d || header.readUInt16BE(103) > 0);
}

// One transaction, so a failing step leaves the file as it found it.
export function migrate(db: Database.Database): void {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    refuseUnknown(version, !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table'").get());
    for (let step = version; step < MIGRATIONS.length; step++) {
      db.exec(MIGRATIONS[step]);
      db.pragma(`user_version = ${step + 1}`);
    }
  })();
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
