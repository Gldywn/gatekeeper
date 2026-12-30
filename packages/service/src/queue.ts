import { randomUUID } from "node:crypto";
import type { AccessMode } from "@gatekeeper/shared";
import { connectionLabel } from "../../shared/src/connection.js";
import { tablesPg } from "../../sql/src/pg/inspect.js";
import { LEASE_MS, MAX_WAIT_MS, NOTIFY_COOLDOWN_MS } from "./config.js";
import type { ModelReviews } from "./models.js";
import { postgresPermissions, postgresVerdict } from "./postgres-input.js";
import { verifyReference } from "./preparation.js";
import { handOffAlerts, remindAlerts } from "./store/alerts.js";
import { logAudit } from "./store/audit.js";
import { notifyDecision, OPEN_STATES, queueTransaction, type StoreContext } from "./store/db.js";
import { claimNext, settleQueue, submit, withdrawExecution } from "./store/requests.js";
import { type Destination, type GatekeeperRequest, StoreError } from "./store/types.js";

export type Profile = Destination & {
  name: string;
  tag?: string | null;
  schemaAccess?: boolean;
  activation?: string;
  revisions?: string[];
  readOnly?: boolean;
};

// The armed mode stays in memory, so a restart or a new owner returns every connection to Read.
// Every current profile has a row, Read included. Each change or reset rotates the generation,
// so a decision bound to an earlier one never runs, even after a return to the same mode.
export function armMode(ctx: StoreContext, target: Destination, mode: AccessMode) {
  const row = ctx.db
    .prepare(`SELECT m.read_only FROM modes m JOIN profiles p USING (profile_id, destination_revision)
      WHERE m.profile_id=? AND m.destination_revision=?`)
    .get(target.profileId, target.destinationRevision) as { read_only: number } | undefined;
  if (!row || (mode !== "read" && row.read_only)) return null;
  const generation = randomUUID();
  ctx.db
    .prepare("UPDATE modes SET mode=?, generation=? WHERE profile_id=? AND destination_revision=?")
    .run(mode, generation, target.profileId, target.destinationRevision);
  return { mode, generation };
}

export function currentMode(ctx: StoreContext, target: Destination) {
  return ctx.db
    .prepare(`SELECT m.mode, m.generation FROM modes m JOIN profiles p USING
      (profile_id, destination_revision) WHERE m.profile_id=? AND m.destination_revision=?`)
    .get(target.profileId, target.destinationRevision) as
    | { mode: AccessMode; generation: string }
    | undefined;
}

// Per-connection state that a restart drops: the directory, delegations and metadata waits.
export function createTemporaryTables({ db }: StoreContext) {
  db.exec(`CREATE TEMP TABLE dismissed AS SELECT * FROM recommendations WHERE 0;
  CREATE TEMP TRIGGER invalidate_dismissal AFTER INSERT ON recommendations BEGIN
    DELETE FROM dismissed WHERE profile_id=NEW.profile_id
      AND destination_revision=NEW.destination_revision AND schema_name=NEW.schema_name
      AND table_name=NEW.table_name AND column_name=NEW.column_name AND property=NEW.property;
  END;
  CREATE TEMP TABLE profiles (
    installation_id TEXT NOT NULL, profile_id TEXT PRIMARY KEY, destination_revision TEXT NOT NULL,
    activation TEXT, revisions TEXT NOT NULL,
    name TEXT NOT NULL, tag TEXT, label TEXT NOT NULL, schema_access INTEGER NOT NULL, read_only INTEGER NOT NULL
  );
  CREATE TEMP VIEW contexts AS SELECT installation_id,profile_id,destination_revision FROM profiles
    UNION SELECT installation_id,profile_id,j.value FROM profiles,json_each(revisions) j;
  CREATE TEMP VIEW targets AS SELECT * FROM profiles p WHERE NOT EXISTS (
    SELECT 1 FROM profiles q WHERE q.profile_id<>p.profile_id
    AND (q.label=p.label OR (p.label<>p.name AND q.name=p.label)));
  CREATE TEMP TABLE modes (
    profile_id TEXT NOT NULL, destination_revision TEXT NOT NULL, read_only INTEGER NOT NULL,
    mode TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(profile_id, destination_revision)
  );
  CREATE TEMP TABLE auto_modes (
    profile_id TEXT NOT NULL, destination_revision TEXT NOT NULL, activation TEXT NOT NULL,
    revision TEXT NOT NULL, PRIMARY KEY(profile_id, destination_revision)
  );
  -- Relay sessions cannot outlive this child. A restored request still needs its
  -- exact revision and grant, but has no live session that can replay its key.
  CREATE TEMP TABLE preparations (request_id TEXT PRIMARY KEY, activation TEXT, reference TEXT);
  CREATE TEMP TRIGGER forget_preparation AFTER DELETE ON requests BEGIN
    DELETE FROM preparations WHERE request_id=OLD.id;
  END;
  CREATE TEMP TABLE session_targets (
    session_id TEXT NOT NULL, generation TEXT NOT NULL, reference TEXT, prompt_until INTEGER, prompt_target TEXT, PRIMARY KEY(session_id,generation)
  );
  CREATE TEMP TABLE database_notices (
    session_id TEXT NOT NULL, profile_id TEXT NOT NULL, PRIMARY KEY(session_id,profile_id)
  );
  CREATE TEMP TABLE metadata (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, generation TEXT NOT NULL,
    target TEXT NOT NULL, filter TEXT, expires INTEGER NOT NULL,
    batch TEXT, answer TEXT
  );
  CREATE INDEX temp.metadata_grant ON metadata(generation);
  CREATE TEMP TABLE metadata_timeouts (generation TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TEMP VIEW current_grants AS
    SELECT g.*, r.channel, p.name, p.label, p.schema_access,p.activation AS database_activation FROM grants g JOIN registrations r ON r.id = g.registration_id
    JOIN profiles p USING (installation_id, profile_id, destination_revision) WHERE r.channel IN ('relay','ask');
  CREATE TEMP VIEW current_metadata AS
    SELECT m.*,g.allowed,g.profile_id,g.destination_revision,g.schema_access,g.registration_id
    FROM metadata m JOIN current_grants g USING (generation) WHERE m.target=g.label;
  CREATE TEMP VIEW pending_access AS
    SELECT generation FROM current_metadata WHERE NOT allowed
    UNION SELECT generation FROM session_targets t JOIN current_grants g USING(generation)
      WHERE NOT allowed AND prompt_until IS NOT NULL AND prompt_target=g.label;
  CREATE TEMP VIEW current_targets AS
    SELECT t.request_id, g.* FROM request_targets t
    JOIN current_grants g USING (installation_id, registration_id, profile_id, destination_revision, generation)
    JOIN requests r ON r.id = t.request_id
    LEFT JOIN preparations a USING(request_id)
    WHERE (a.activation IS NULL OR a.activation=g.database_activation)
      AND r.profile_id = g.profile_id AND r.destination_revision = g.destination_revision
      AND ((g.allowed AND r.released = 1)
        OR (NOT g.allowed AND r.released = 0 AND r.state = 'pending'));`);
}

const unavailable = "Database unavailable.";
const unavailableResult = { reason: unavailable, gatekeeperWarnings: [unavailable] };

export const switchReason = "The database changed before the request was sent.";
type Retirement = "switch" | "withdraw" | "decline" | "revoke" | "reconcile" | "restart";

// Waiting requests are declined unless `keep` holds the drain for the person to decide.
export function drain(ctx: StoreContext, keep = false) {
  // Revocation or a profile edit may already have removed the grant while a read finishes.
  const active = ctx.db
    .prepare(`SELECT t.target AS running, t.profile_id AS profileId,
    t.destination_revision AS destinationRevision FROM requests r
    LEFT JOIN request_targets t ON t.request_id=r.id WHERE r.state='executing' LIMIT 1`)
    .get() as
    | { running: string | null; profileId: string | null; destinationRevision: string | null }
    | undefined;
  if (active) {
    if (!active.running) throw Error();
    return active;
  }
  const waiting = ctx.db
    .prepare("SELECT id,state FROM requests WHERE state IN ('pending','leased')")
    .all() as { id: string; state: string }[];
  if (keep && waiting.length) return { pending: waiting.length };
  for (const row of waiting) reject(ctx, row.id, row.state, "restart");
  ctx.db.exec("DELETE FROM grants WHERE NOT allowed; DELETE FROM metadata");
  notifyDecision(ctx);
  return { drained: true };
}

export function reject(
  ctx: StoreContext,
  id: string,
  fromState: string,
  cause: Retirement | "unmatched",
) {
  const change = ctx.db
    .prepare(`UPDATE requests SET state = 'rejected', decided_at = ?,
    result_json = ?, lease_id = NULL, lease_expires_at = NULL,
    policy_json = json_set(coalesce(policy_json,'{}'), '$.targetRejection', ?)
    WHERE id = ? AND state IN ('pending','leased')`)
    .run(
      ctx.now(),
      JSON.stringify(cause === "switch" ? { reason: switchReason } : unavailableResult),
      cause,
      id,
    );
  if (!change.changes) throw new Error();
  logAudit(ctx, { requestId: id, event: "rejected", fromState, toState: "rejected" });
  notifyDecision(ctx);
}

// Always in the transaction removing authority. Executing work may still settle for history.
// Overdue work expires first, so a refusal only ever ends work that was still live.
export function invalidate(ctx: StoreContext, cause: Retirement) {
  settleQueue(ctx);
  ctx.db.exec(
    "DELETE FROM metadata_timeouts WHERE generation NOT IN (SELECT generation FROM current_grants)",
  );
  const stale = ctx.db
    .prepare(`SELECT id, state FROM requests r WHERE state IN ('pending','leased')
    AND NOT EXISTS (SELECT 1 FROM current_targets WHERE request_id = r.id)`)
    .all() as { id: string; state: string }[];
  for (const row of stale) reject(ctx, row.id, row.state, cause);
  notifyDecision(ctx);
}

export function forgetPreparation({ db }: StoreContext, id: string) {
  db.prepare(`INSERT OR IGNORE INTO database_notices SELECT session_id,profile_id
    FROM session_targets JOIN current_grants USING(generation) WHERE profile_id=? AND channel='relay'`).run(
    id,
  );
  db.prepare(
    "UPDATE session_targets SET reference=NULL WHERE generation IN (SELECT generation FROM current_grants WHERE profile_id=?)",
  ).run(id);
  db.prepare(
    "DELETE FROM metadata WHERE (answer IS NULL OR json_extract(answer,'$.end') IS NULL) AND generation IN (SELECT generation FROM current_grants WHERE profile_id=? AND allowed)",
  ).run(id);
}

function insertProfile({ db }: StoreContext, installationId: string, p: Profile) {
  db.prepare("INSERT INTO profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    installationId,
    p.profileId,
    p.destinationRevision,
    p.activation ?? null,
    JSON.stringify(p.revisions ?? []),
    p.name,
    p.tag ?? null,
    connectionLabel(p.name, p.tag, p.readOnly),
    Number(!!p.schemaAccess),
    Number(p.readOnly !== false),
  );
  if (p.schemaAccess)
    db.prepare("INSERT OR IGNORE INTO schema_hints VALUES (?,?)").run(
      p.profileId,
      p.destinationRevision,
    );
}

const reserved =
  "json_extract(policy_json,'$.reservation') IS NOT NULL AND json_extract(policy_json,'$.handedOff') IS NULL";

export function switchDatabase(
  ctx: StoreContext,
  installationId: string,
  expected: string,
  next: Profile,
) {
  const { db } = ctx;
  const id = next.profileId;
  if (
    !next.activation ||
    next.activation === expected ||
    !db.prepare("SELECT 1 FROM profiles WHERE profile_id=? AND activation=?").get(id, expected)
  )
    return null;
  const open = db
    .prepare(`SELECT id,state,lease_id,
    ${reserved} AS reserved
    FROM requests WHERE profile_id=? AND state IN ('pending','leased','executing')`)
    .all(id) as { id: string; state: string; lease_id: string; reserved: number }[];
  if (open.some((row) => row.state === "executing" && !row.reserved)) return { busy: true };
  forgetPreparation(ctx, id);
  for (const row of open) {
    if (row.state === "executing") withdrawExecution(ctx, row.id, row.lease_id);
    reject(ctx, row.id, row.state === "executing" ? "leased" : row.state, "switch");
  }
  db.prepare("DELETE FROM auto_modes WHERE profile_id=?").run(id);
  db.prepare("DELETE FROM modes WHERE profile_id=?").run(id);
  db.prepare("DELETE FROM grants WHERE profile_id=? AND NOT allowed").run(id);
  db.prepare("DELETE FROM profiles WHERE profile_id=?").run(id);
  insertProfile(ctx, installationId, next);
  db.prepare("INSERT INTO modes VALUES (?,?,?,'read',?)").run(
    id,
    next.destinationRevision,
    Number(next.readOnly !== false),
    randomUUID(),
  );
  db.prepare("INSERT OR REPLACE INTO last_activation VALUES (1,?)").run(next.activation);
  invalidate(ctx, "switch");
  return {};
}

export function setProfiles(ctx: StoreContext, installationId: string, profiles: Profile[]) {
  expireMetadata(ctx);
  for (const p of profiles) {
    if (
      ctx.db
        .prepare(`SELECT 1 FROM profiles WHERE profile_id=? AND
      (destination_revision<>? OR activation IS NOT ? OR schema_access<>? OR read_only<>?)`)
        .get(
          p.profileId,
          p.destinationRevision,
          p.activation ?? null,
          Number(!!p.schemaAccess),
          Number(p.readOnly !== false),
        )
    )
      forgetPreparation(ctx, p.profileId);
  }
  ctx.db.exec("DELETE FROM profiles");
  for (const p of profiles) insertProfile(ctx, installationId, p);
  ctx.db.exec(`INSERT OR IGNORE INTO schema_hints SELECT profile_id,destination_revision FROM profiles JOIN schema_hint_closed USING(profile_id);
    DELETE FROM schema_hint_closed;`);
  ctx.db.exec(`DELETE FROM modes WHERE NOT EXISTS (SELECT 1 FROM profiles p
    WHERE p.profile_id = modes.profile_id AND p.destination_revision = modes.destination_revision)`);
  // A new destination, or protection turned on or off, starts in Read under a new generation.
  const start = ctx.db.prepare("INSERT OR REPLACE INTO modes VALUES (?, ?, ?, 'read', ?)");
  for (const p of ctx.db
    .prepare(`SELECT p.profile_id, p.destination_revision, p.read_only FROM profiles p
      LEFT JOIN modes m USING (profile_id, destination_revision)
      WHERE m.read_only IS NULL OR m.read_only != p.read_only`)
    .all() as { profile_id: string; destination_revision: string; read_only: number }[])
    start.run(p.profile_id, p.destination_revision, p.read_only, randomUUID());
  ctx.db.exec(`DELETE FROM grants WHERE NOT EXISTS (SELECT 1 FROM contexts c WHERE
    grants.installation_id=c.installation_id AND grants.profile_id=c.profile_id AND grants.destination_revision=c.destination_revision)
    OR (NOT allowed AND generation NOT IN (SELECT generation FROM current_grants))`);
  for (const table of [
    "schema_hints",
    "auto_modes",
    "permissions",
    "recommendations",
    "dismissed",
    "ask_questions",
  ])
    ctx.db.exec(`DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM ${table === "auto_modes" ? "profiles" : "contexts"} p
      WHERE p.profile_id = ${table}.profile_id AND p.destination_revision = ${table}.destination_revision)`);
  ctx.db.exec(`DELETE FROM metadata WHERE id NOT IN
    (SELECT id FROM current_metadata WHERE filter IS NULL OR schema_access)`);
  invalidate(ctx, "reconcile");
}

// An owner may poll after the deadline even when the caller left before it.
// Only the service can witness the actual timeout. Keep one per live grant.
export function expireMetadata(ctx: StoreContext) {
  const now = ctx.now();
  ctx.db
    .prepare(`INSERT OR REPLACE INTO metadata_timeouts
      SELECT generation,max(expires) FROM current_metadata WHERE expires<=?
      AND allowed AND answer IS NULL AND (filter IS NULL OR schema_access) GROUP BY generation`)
    .run(now);
  // A bounded tool wait must not shorten the person's time to decide on first access.
  ctx.db
    .prepare(`UPDATE session_targets SET prompt_until=expires+?,prompt_target=target
    FROM current_metadata m WHERE m.session_id=session_targets.session_id
    AND m.generation=session_targets.generation AND m.expires<=? AND NOT m.allowed
    AND m.filter IS NULL AND session_targets.prompt_until IS NULL`)
    .run(ctx.ttl - MAX_WAIT_MS, now);
  ctx.db
    .prepare(
      "UPDATE session_targets SET prompt_until=NULL,prompt_target=NULL WHERE prompt_until<=?",
    )
    .run(now);
  ctx.db.prepare("DELETE FROM metadata WHERE expires <= ?").run(now);
}

// Do not let a future submission revive a prompt after its last ticket goes away. An overdue
// proposal expires first, at the same instant, so none is left waiting without its prompt.
function discardEmptyPrompts(ctx: StoreContext) {
  const now = ctx.now();
  settleQueue(ctx, now);
  expireMetadata(ctx);
  ctx.db
    .prepare(`DELETE FROM grants WHERE NOT allowed AND generation NOT IN
    (SELECT t.generation FROM requests r JOIN current_targets t ON t.request_id = r.id
    WHERE state = 'pending' AND expires_at > ? UNION SELECT generation FROM pending_access)`)
    .run(now);
}

export function listGrants(ctx: StoreContext, after = "", retained = false) {
  discardEmptyPrompts(ctx);
  if (!after)
    ctx.db.exec(
      "DELETE FROM session_targets WHERE generation NOT IN (SELECT generation FROM current_grants)",
    );
  // Two fully escaped 200-unit strings per row still fit the 1 MiB control frame.
  const limit = 256;
  const grants = ctx.db
    .prepare(`SELECT registration_id AS registrationId, profile_id AS profileId,
    destination_revision AS destinationRevision, generation, allowed,
    generation IN (SELECT t.generation FROM requests r JOIN current_targets t ON t.request_id = r.id
    WHERE state IN ('pending','leased','executing') UNION SELECT generation FROM pending_access) AS pending,
    generation IN (SELECT t.generation FROM requests r JOIN current_targets t ON t.request_id = r.id
    WHERE state IN ('pending','leased') UNION SELECT generation FROM current_metadata WHERE answer IS NULL) AS unsent,
    (SELECT min(expires) FROM current_metadata m WHERE m.generation=current_grants.generation
      AND m.allowed AND m.answer IS NULL AND (m.filter IS NULL OR m.schema_access)) AS metadataUntil,
    (SELECT expires FROM metadata_timeouts WHERE generation=current_grants.generation) AS metadataExpired
    FROM current_grants
    WHERE generation > @after
    UNION ALL
    SELECT registration_id, profile_id, destination_revision, generation, allowed, 0, 0, NULL, NULL
    FROM grants JOIN contexts USING(installation_id,profile_id,destination_revision)
    WHERE @retained AND allowed AND generation > @after
      AND generation NOT IN (SELECT generation FROM current_grants)
    ORDER BY generation LIMIT @limit`)
    .all({ after, retained: Number(retained), limit: limit + 1 }) as { generation: string }[];
  return {
    grants: grants.slice(0, limit),
    next: grants.length > limit ? grants[limit - 1].generation : undefined,
  };
}

export function decide(
  ctx: StoreContext,
  generation: string,
  decision: "allow" | "decline" | "withdraw",
) {
  discardEmptyPrompts(ctx);
  if (decision !== "allow") {
    const deleted = ctx.db
      .prepare("DELETE FROM grants WHERE generation = ? AND allowed = ?")
      .run(generation, Number(decision === "withdraw"));
    if (!deleted.changes) return null;
    invalidate(ctx, decision);
    return {};
  }
  const released = ctx.db
    .prepare(`UPDATE requests SET alert_stage = 0, released = 1
    WHERE state = 'pending' AND expires_at > ? AND id IN
      (SELECT request_id FROM current_targets WHERE generation = ? AND NOT allowed)`)
    .run(ctx.now(), generation);
  if (
    !released.changes &&
    !ctx.db.prepare("SELECT 1 FROM pending_access WHERE generation=?").get(generation)
  )
    return null;
  if (
    !ctx.db
      .prepare("UPDATE grants SET allowed = 1 WHERE generation = ? AND NOT allowed")
      .run(generation).changes
  )
    throw new Error();
  // A call for the schema waits on this answer to learn whether sharing is off.
  notifyDecision(ctx);
  return {};
}

type Unsent = { id: string; state: "pending" | "leased" };

function finishUnsent(ctx: StoreContext, rows: Unsent[], end: "failed" | "cancelled") {
  const result =
    end === "failed"
      ? JSON.stringify({ error: "The connection failed. The request was not sent." })
      : null;
  const settle =
    ctx.db.prepare(`UPDATE requests SET state=?,decided_at=?,result_json=?,lease_id=NULL,lease_expires_at=NULL
    WHERE id=? AND state=?`);
  for (const { id, state } of rows) {
    if (!settle.run(end, ctx.now(), result, id, state).changes) throw Error();
    logAudit(ctx, { requestId: id, event: end, fromState: state, toState: end });
  }
}

// An opening can have external effects even before a query has a review
// lease. A new owner cannot resume it or know which rows already ran.
export function interruptOpenings(ctx: StoreContext) {
  const rows = ctx.db
    .prepare(`SELECT id,state FROM requests
    WHERE state='pending' AND json_extract(policy_json,'$.opening')=1`)
    .all() as Unsent[];
  finishUnsent(ctx, rows, "failed");
  if (rows.length) notifyDecision(ctx);
}

function markOpening(ctx: StoreContext, rows: { id: string }[]) {
  const mark = ctx.db.prepare(`UPDATE requests
    SET policy_json=json_set(coalesce(policy_json,'{}'),'$.opening',1)
    WHERE id=? AND state IN ('pending','leased') AND json_extract(policy_json,'$.opening') IS NULL`);
  for (const { id } of rows) mark.run(id);
}

// A waiting preview has no SQL, lease or review authority. The host can only
// settle unsent work for the same revision, after expiry and grant checks.
export function opening(
  ctx: StoreContext,
  target: Destination & { after?: string },
  end?: "failed" | "cancelled",
) {
  const now = ctx.now();
  if (end) {
    // A disconnected route cannot carry an old reservation into a later opening.
    const rows = ctx.db
      .prepare(`SELECT r.id,r.lease_id FROM requests r JOIN current_targets t ON t.request_id=r.id
      WHERE t.profile_id=? AND t.destination_revision=? AND r.state='executing' AND ${reserved}`)
      .all(target.profileId, target.destinationRevision) as { id: string; lease_id: string }[];
    for (const row of rows) withdrawExecution(ctx, row.id, row.lease_id);
    finishUnsent(
      ctx,
      rows.map(({ id }) => ({ id, state: "leased" })),
      end,
    );
  }
  const pending = ctx.db
    .prepare(`SELECT r.id,r.state,r.intent,r.created_at AS createdAt,r.expires_at AS expiresAt,
    t.registration_id AS registrationId, r.session_id AS sessionId,s.session_label AS sessionLabel
    FROM requests r JOIN current_targets t ON t.request_id=r.id
    LEFT JOIN sessions s ON s.session_id=r.session_id
    WHERE t.profile_id=? AND t.destination_revision=? AND t.allowed
    AND r.state IN ('pending','leased') AND r.expires_at>?
    AND r.id>? ORDER BY r.id LIMIT ?`)
    .all(
      target.profileId,
      target.destinationRevision,
      now,
      end ? "" : (target.after ?? ""),
      end ? -1 : 33,
    ) as Unsent[];
  const metadata =
    ctx.db.prepare(`SELECT id FROM current_metadata WHERE profile_id=? AND destination_revision=?
    AND allowed AND expires>? AND answer IS NULL AND (filter IS NULL OR schema_access)`);
  const args = [target.profileId, target.destinationRevision, now];
  if (!end) {
    const page = pending.slice(0, 32);
    markOpening(ctx, page);
    return {
      pending: page,
      metadata: !!metadata.get(...args),
      next: pending.length > 32 ? pending[31].id : undefined,
    };
  }
  finishUnsent(ctx, pending, end);
  const finish = ctx.db.prepare("UPDATE metadata SET answer=? WHERE id=?");
  for (const { id } of metadata.all(...args) as { id: string }[])
    finish.run(JSON.stringify({ end }), id);
  // A stopped route must never accept a preparation from before the disconnect.
  if (currentMode(ctx, target)) forgetPreparation(ctx, target.profileId);
  armMode(ctx, target, "read");
  notifyDecision(ctx);
  return {};
}

export function claim(
  ctx: StoreContext,
  child: string,
  target: Destination & { opened?: boolean; model?: unknown },
  models?: ModelReviews,
) {
  const request = claimNext(ctx, child, LEASE_MS, target);
  if (!request) return null;
  const binding = ctx.db
    .prepare(`SELECT generation, registration_id AS registrationId FROM current_targets
    WHERE request_id = ? AND profile_id = ? AND destination_revision = ? AND allowed`)
    .get(request.id, target.profileId, target.destinationRevision) as
    | { generation: string; registrationId: string }
    | undefined;
  if (!binding || request.expiresAt <= ctx.now()) throw new Error();
  // Recomputed for a ticket submitted before verdicts were recorded, or under another parser.
  const verdict = postgresVerdict(request.sql);
  ctx.db.prepare("UPDATE requests SET verdict = ? WHERE id = ?").run(verdict, request.id);
  // Only the first lease can use the delegation in effect at submission.
  // A reclaimed proposal must not trigger another evaluation or approval.
  const saved = request.policy as { activation?: string; modelChecked?: number } | null;
  const activation = saved?.activation;
  const automatic =
    activation && verdict === "read"
      ? (ctx.db
          .prepare(`SELECT activation,revision FROM auto_modes
          WHERE profile_id=? AND destination_revision=? AND activation=?`)
          .get(target.profileId, target.destinationRevision, activation) as
          | { activation: string; revision: string }
          | undefined)
      : undefined;
  // An existing route can claim a later request without a waiting preview.
  if (target.opened) markOpening(ctx, [request]);
  if (request.leaseExpiresAt! > request.expiresAt) {
    ctx.db
      .prepare("UPDATE requests SET lease_expires_at = expires_at WHERE id = ?")
      .run(request.id);
    request.leaseExpiresAt = request.expiresAt;
  }
  let relations: { name: string; schema: string | null }[] | undefined;
  try {
    const tables = tablesPg(request.sql);
    if (
      tables &&
      tables.length <= 16 &&
      tables.every((t) => t.name.length <= 512 && (t.schema?.length ?? 0) <= 512)
    )
      relations = tables;
  } catch {
    // Missing annotations do not prevent review.
  }
  const armed = currentMode(ctx, target);
  const row = {
    requestId: request.id,
    verdict,
    mode: armed?.mode,
    modeGeneration: armed?.generation,
    permissionPlan: postgresPermissions(request.sql),
    automatic,
    relations,
    leaseId: request.leaseId,
    leaseExpiresAt: request.leaseExpiresAt,
    ...binding,
    profileId: target.profileId,
    destinationRevision: target.destinationRevision,
    sql: request.sql,
    intent: request.intent,
    sessionId: request.sessionId,
    sessionLabel: ctx.db
      .prepare("SELECT session_label FROM sessions WHERE session_id = ?")
      .pluck()
      .get(request.sessionId),
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
  };
  // A stale selection consumes no paid check. Never transfer an activation
  // to a later lease, even if the current selection cannot be used.
  // No change or unknown statement reaches a model.
  const planned =
    saved?.modelChecked || verdict !== "read" ? undefined : models?.plan(row, target.model);
  if (activation || planned)
    ctx.db
      .prepare(
        "UPDATE requests SET policy_json=json_patch(COALESCE(policy_json,'{}'),?) WHERE id=?",
      )
      .run(JSON.stringify({ activation: null, modelChecked: planned ? 1 : undefined }), request.id);
  return { ...row, planned };
}

// Run at transport handoff so a withdrawn grant cannot disclose a label.
export function targetRefusal(ctx: StoreContext, registrationId: string, target: string) {
  const labels = ctx.db
    .prepare(`SELECT label FROM current_grants g
    WHERE registration_id=? AND allowed AND name=?
    AND NOT EXISTS (SELECT 1 FROM profiles WHERE label=?)
    AND label IN (SELECT label FROM targets) ORDER BY label`)
    .pluck()
    .all(registrationId, target, target);
  return labels.length
    ? [
        "Use the exact connection label as target. If you don't know it, ask.",
        ...labels.map((label) => JSON.stringify(label)),
      ].join("\n")
    : unavailable;
}

export function visible(ctx: StoreContext, request: GatekeeperRequest, registrationId: string) {
  if (
    (request.state === "rejected" &&
      (request.policy as { targetRejection?: string } | null)?.targetRejection === "switch") ||
    request.state === "expired" ||
    request.state === "cancelled" ||
    ctx.db
      .prepare("SELECT 1 FROM current_targets WHERE request_id = ? AND registration_id = ?")
      .get(request.id, registrationId)
  )
    return request;
  if (
    (request.state === "approved" || request.state === "failed") &&
    ctx.db
      .prepare(`SELECT 1 FROM request_targets t
    JOIN grants g USING (installation_id, registration_id, profile_id, destination_revision, generation)
    WHERE t.request_id=? AND g.allowed AND g.registration_id=?`)
      .get(request.id, registrationId)
  ) {
    if (
      request.state === "failed" &&
      (request.result as { error?: string } | null)?.error === "execution_unknown"
    )
      return { ...request, result: { error: "execution_unknown" } };
    return { ...request, withheld: true, result: null };
  }
  return { ...request, state: "rejected" as const, result: unavailableResult };
}

export function pollSession(ctx: StoreContext, sessionId: string) {
  // Only open tickets count toward backpressure. Bound recent decisions separately
  // so even 2,000 fully escaped characters per intent fit the relay's 32 MiB frame.
  const limit = 200;
  const list = `SELECT id AS requestId, intent, CASE WHEN state IN ('expired','cancelled') THEN state
    WHEN state IN ('approved','failed') AND NOT EXISTS (SELECT 1 FROM current_targets WHERE request_id=r.id)
      AND EXISTS (SELECT 1 FROM request_targets t JOIN grants g USING (installation_id,registration_id,profile_id,destination_revision,generation)
        WHERE t.request_id=r.id AND g.allowed) THEN
          CASE WHEN state='failed' AND json_extract(result_json,'$.error')='execution_unknown' THEN 'failed' ELSE 'settled' END
    WHEN NOT EXISTS (SELECT 1 FROM current_targets WHERE request_id = r.id) THEN 'rejected'
    WHEN withheld IS NOT NULL AND state IN ('approved','failed') AND result_json IS NULL THEN 'settled'
    ELSE state END AS state
    FROM requests r WHERE session_id = ?`;
  const open = ctx.db
    .prepare<[string], { state: string }>(`${list} AND state IN ${OPEN_STATES} ORDER BY created_at`)
    .all(sessionId);
  const recent = ctx.db
    .prepare<[string, number, number], { state: string }>(`${list} AND decided_at > ?
    ORDER BY decided_at DESC, rowid DESC LIMIT ?`)
    .all(sessionId, ctx.now() - ctx.resultTtl, limit + 1);
  return {
    results: open.concat(recent.slice(0, limit)),
    pending: open.filter((row) => row.state !== "rejected").length,
    ...(recent.length > limit && { truncated: true }),
  };
}

function checkReplay(
  ctx: StoreContext,
  request: GatekeeperRequest,
  registrationId: string,
  target: string,
) {
  // Verify the original binding without consulting today's directory.
  const binding = ctx.db
    .prepare(`SELECT profile_id AS profileId, destination_revision AS destinationRevision
    FROM request_targets WHERE request_id = ? AND registration_id = ? AND target = ?`)
    .get(request.id, registrationId, target) as
    | { profileId: string | null; destinationRevision: string | null }
    | undefined;
  if (
    !binding ||
    binding.profileId !== request.profileId ||
    binding.destinationRevision !== request.destinationRevision
  )
    throw new StoreError("IDEMPOTENCY_MISMATCH", "Target mismatch.");
}

export type AskBinding = { conversationId: string; generation: string };

export function grantAsk(
  { db }: StoreContext,
  {
    registrationId,
    conversationId,
    profileId,
    destinationRevision,
    share,
  }: Destination & {
    registrationId: string;
    conversationId: string;
    share?: boolean;
  },
  agent: string,
) {
  // Only the first Send starts a conversation, and it says whether results are shared.
  if (share !== undefined)
    db.prepare(`INSERT INTO conversations (id,agent,profile_id,destination_revision,share_results)
      VALUES (?,?,?,?,?)
      -- A refused first Send leaves the choice open. After a lost reply a retry can
      -- still withhold results, but only the sharing switch can turn them back on.
      ON CONFLICT(id) DO UPDATE SET share_results=excluded.share_results
      WHERE profile_id=excluded.profile_id AND destination_revision=excluded.destination_revision AND agent=excluded.agent AND (active_at=0 OR excluded.share_results=0)`).run(
      conversationId,
      agent,
      profileId,
      destinationRevision,
      Number(share),
    );
  const grant = db
    .prepare(`INSERT INTO grants
    (installation_id,registration_id,profile_id,destination_revision,generation,allowed)
    SELECT p.installation_id,r.id,p.profile_id,p.destination_revision,?,1
    FROM profiles p JOIN conversations c USING(profile_id,destination_revision)
    JOIN registrations r ON r.id=? AND r.channel='ask'
    WHERE c.id=? AND c.agent=? AND p.profile_id=? AND p.destination_revision=?
    ON CONFLICT(installation_id,registration_id,profile_id,destination_revision)
    DO UPDATE SET allowed=1 RETURNING generation`)
    .get(randomUUID(), registrationId, conversationId, agent, profileId, destinationRevision);
  if (!grant) throw Error();
  return grant;
}

export function askTarget(
  { db }: StoreContext,
  registrationId: string,
  ask: AskBinding,
  agent: string,
) {
  return db
    .prepare(`SELECT g.* FROM current_grants g JOIN conversations c USING(profile_id,destination_revision)
    WHERE g.channel='ask' AND g.allowed AND g.registration_id=? AND g.generation=?
    AND c.id=? AND c.agent=?`)
    .get(registrationId, ask.generation, ask.conversationId, agent) as
    | {
        database_activation: string | null;
        label: string;
        installation_id: string;
        profile_id: string;
        destination_revision: string;
        generation: string;
        allowed: number;
      }
    | undefined;
}

export function bindTarget(
  ctx: StoreContext,
  registrationId: string,
  sessionId: string,
  target: string | AskBinding,
) {
  if (typeof target !== "string") {
    const agent = ctx.db
      .prepare("SELECT harness FROM sessions WHERE session_id=? AND conversation_id=?")
      .pluck()
      .get(sessionId, target.conversationId) as string | undefined;
    const bound = agent && askTarget(ctx, registrationId, target, agent);
    if (!bound) throw Error();
    return bound;
  }
  const [match] = ctx.db.prepare("SELECT * FROM targets WHERE label = ?").all(target) as {
    label: string;
    installation_id: string;
    profile_id: string;
    destination_revision: string;
  }[];
  if (!match) return null;
  discardEmptyPrompts(ctx);
  const key = [match.installation_id, registrationId, match.profile_id, match.destination_revision];
  ctx.db
    .prepare(`INSERT INTO grants (installation_id,registration_id,profile_id,destination_revision,generation)
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM registrations WHERE id=? AND channel='relay')
      ON CONFLICT DO NOTHING`)
    .run(...key, randomUUID(), registrationId);
  const grant = ctx.db
    .prepare(`SELECT generation,allowed FROM current_grants
      WHERE channel='relay' AND installation_id=? AND registration_id=? AND profile_id=? AND destination_revision=?`)
    .get(...key) as { generation: string; allowed: number } | undefined;
  if (!grant) throw Error();
  ctx.db
    .prepare("INSERT OR IGNORE INTO session_targets(session_id,generation) VALUES (?,?)")
    .run(sessionId, grant.generation);
  return { ...match, ...grant };
}

export class LabelRequired extends Error {}

export function submitTargeted(
  ctx: StoreContext,
  registrationId: string,
  ready: () => boolean,
  input: Parameters<typeof submit>[1] & { target: string | AskBinding; databaseRef?: string },
) {
  return queueTransaction(ctx, () => {
    if (typeof input.target === "string")
      verifyReference(
        ctx,
        input.sessionId,
        registrationId,
        input.target,
        input.databaseRef,
        input.idempotencyKey,
      );
    const { request, created } = submit(ctx, input);
    if (!created) {
      if (typeof input.target === "string") checkReplay(ctx, request, registrationId, input.target);
      else if (
        !ctx.db
          .prepare(
            "SELECT 1 FROM current_targets WHERE request_id=? AND registration_id=? AND generation=?",
          )
          .get(request.id, registrationId, input.target.generation)
      )
        throw Error();
      return { request, created };
    }
    // No approval in any mode can run it, so it never becomes a card.
    const verdict = postgresVerdict(input.sql);
    if (verdict === "blocked") throw new StoreError("BLOCKED", "Blocked statement.");
    const match = bindTarget(ctx, registrationId, input.sessionId, input.target);
    // Roll back the ticket too so a corrected label can use the same key.
    if (
      !match &&
      typeof input.target === "string" &&
      targetRefusal(ctx, registrationId, input.target) !== unavailable
    )
      throw new LabelRequired();
    const generation = match?.generation ?? null;
    const destination = {
      profileId: match?.profile_id ?? null,
      destinationRevision: match?.destination_revision ?? null,
      released: !!match?.allowed,
    };
    const stamped = ctx.db
      .prepare(`UPDATE requests SET profile_id = ?, destination_revision = ?, released = ?,
        alert_stage = ?, verdict = ?, told = ? WHERE id = ?`)
      .run(
        destination.profileId,
        destination.destinationRevision,
        Number(destination.released),
        destination.released ? 0 : 2,
        verdict,
        typeof input.target === "string" ? null : 0,
        request.id,
      );
    const bound = ctx.db
      .prepare(`INSERT INTO request_targets
      (request_id, registration_id, target, profile_id, destination_revision, installation_id, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        request.id,
        registrationId,
        match?.label ?? input.target,
        destination.profileId,
        destination.destinationRevision,
        match?.installation_id ?? null,
        generation,
      );
    if (typeof input.target === "string" && match)
      ctx.db
        .prepare(`INSERT INTO preparations SELECT ?,activation,? FROM profiles
      WHERE profile_id=?`)
        .run(request.id, input.databaseRef ?? null, destination.profileId);
    if (!stamped.changes || !bound.changes || !ready()) throw new Error();
    // Only a read can run automatically, so only a read defers attention for Auto mode.
    if (match && verdict === "read")
      ctx.db
        .prepare(`UPDATE requests SET policy_json=json_set(COALESCE(policy_json,'{}'),'$.activation',activation)
      FROM auto_modes WHERE auto_modes.profile_id=? AND auto_modes.destination_revision=?
      AND requests.id=?`)
        .run(match.profile_id, match.destination_revision, request.id);
    if (!match) reject(ctx, request.id, "pending", "unmatched");
    // Every new submission returns the reservation, even when already declined.
    return { request: { ...request, ...destination }, created };
  });
}

// When an agent that Auto mode covers on some connection last connected or called a tool, so
// the host can load a local model before the read arrives. A heartbeat does not count.
export function lastCovered(
  ctx: StoreContext,
  registrationFor: (sessionId: string) => string | undefined,
): number | null {
  const covered = ctx.db.prepare(`SELECT 1 FROM current_grants g
    JOIN auto_modes USING (profile_id, destination_revision) WHERE g.registration_id=? AND g.allowed`);
  const recent = ctx.db
    .prepare(`SELECT session_id AS id, last_active AS active FROM sessions
      WHERE left_at IS NULL AND last_active>? ORDER BY last_active DESC`)
    .all(ctx.now() - ctx.rosterIdleTtl) as { id: string; active: number }[];
  return recent.find(({ id }) => covered.get(registrationFor(id) ?? null))?.active ?? null;
}

// Only a ready connection can defer attention while waiting for a lease
// or a live automatic review, at most until half the proposal's lifetime.
export function attention(ctx: StoreContext, models: ModelReviews, ready: Set<string>) {
  const rows = ctx.db
    .prepare(`SELECT r.id, r.alert_stage, r.lease_id, m.activation,
      r.created_at + r.expires_at <= 2 * @now AS halfway
    FROM requests r JOIN current_targets t ON t.request_id=r.id
    LEFT JOIN auto_modes m ON m.profile_id=t.profile_id AND m.destination_revision=t.destination_revision
      AND m.activation=json_extract(r.policy_json, '$.activation')
    WHERE t.allowed AND r.state IN ('pending','leased') AND r.expires_at>@now`)
    .iterate({ now: ctx.now() }) as Iterable<{
    id: string;
    alert_stage: number;
    lease_id: string | null;
    activation: string | null;
    halfway: number;
  }>;
  const due: string[] = [];
  let count = 0;
  for (const row of rows) {
    if (
      !row.halfway &&
      ((row.activation && ready.has(row.activation)) ||
        (row.lease_id && models.covers(row.lease_id, ready)))
    )
      continue;
    count++;
    if (!row.alert_stage && due.length < 256) due.push(row.id);
  }
  // The request to ring for, so that a click on its notification can open it.
  const alert = count
    ? (handOffAlerts(ctx, due, NOTIFY_COOLDOWN_MS) ?? remindAlerts(ctx, NOTIFY_COOLDOWN_MS))
    : null;
  return { count, alert };
}
