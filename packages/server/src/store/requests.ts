import { connectionScopeKey } from "../connection.js";
import { autoCovers } from "./alerts.js";
import { logAudit } from "./audit.js";
import { getConnection } from "./connection.js";
import { digest, isUniqueViolation, OPEN_STATES, type StoreContext, token } from "./db.js";
import { knownCount, type RawRow, toRequest } from "./rows.js";
import { type GatekeeperRequest, type Outcome, type RequestState, StoreError } from "./types.js";

// `created` is false when an idempotency key replayed an existing proposal. The
// desktop alert keys off it, so a retry never raises a second banner. `deferred` says the
// alert of a new proposal waits for the plugin, which raises it only if a human is needed.
export interface SubmitOutcome {
  request: GatekeeperRequest;
  created: boolean;
  deferred: boolean;
}

/** Enqueue a proposal, or return the existing one for a repeated idempotency key. */
export function submit(
  ctx: StoreContext,
  input: {
    sessionId: string;
    sql: string;
    intent?: string;
    idempotencyKey?: string;
    policy?: unknown;
  },
): SubmitOutcome {
  // IMMEDIATE so the idempotency check, the backpressure count, and the insert
  // are one atomic unit across processes; a lost idempotency race falls back to
  // the row the other process inserted.
  const run = ctx.db.transaction((): SubmitOutcome => {
    sweep(ctx);

    if (input.idempotencyKey) {
      const existing = ctx.db
        .prepare("SELECT * FROM requests WHERE session_id = ? AND idempotency_key = ?")
        .get(input.sessionId, input.idempotencyKey) as RawRow | undefined;
      if (existing) {
        // A key is a promise that the same statement is being retried. Reusing it for
        // different SQL would hand back the first statement's approval as if the second
        // had run; refuse it loudly rather than silently confirm the wrong query.
        if (existing.sql !== input.sql) {
          throw new StoreError(
            "IDEMPOTENCY_MISMATCH",
            "This idempotency_key was already used for a different statement.",
          );
        }
        return { request: toRequest(existing), created: false, deferred: false };
      }
    }

    const pending = ctx.db
      .prepare(
        `SELECT count(*) AS n FROM requests WHERE session_id = ? AND state IN ${OPEN_STATES}`,
      )
      .get(input.sessionId) as { n: number };
    if (pending.n >= ctx.maxPending) {
      throw new StoreError(
        "QUEUE_FULL",
        `Session has ${pending.n} open requests (max ${ctx.maxPending})`,
      );
    }

    const now = ctx.now();
    const conn = getConnection(ctx);
    const connection = conn ? connectionScopeKey(conn) : null;
    const deferred = autoCovers(ctx, connection);
    const row: RawRow = {
      id: token("req"),
      created_at: now,
      session_id: input.sessionId,
      sql: input.sql,
      intent: input.intent ?? null,
      idempotency_key: input.idempotencyKey ?? null,
      state: "pending",
      lease_id: null,
      lease_expires_at: null,
      plugin_id: null,
      decided_at: null,
      result_json: null,
      policy_json: input.policy === undefined ? null : JSON.stringify(input.policy),
      expires_at: now + ctx.ttl,
      connection,
    };
    try {
      ctx.db
        .prepare(
          `INSERT INTO requests
              (id, created_at, session_id, sql, intent, idempotency_key, state,
               lease_id, lease_expires_at, plugin_id, decided_at, result_json, policy_json, expires_at, connection, alert_stage)
             VALUES
              (@id, @created_at, @session_id, @sql, @intent, @idempotency_key, @state,
               @lease_id, @lease_expires_at, @plugin_id, @decided_at, @result_json, @policy_json, @expires_at, @connection, @alert_stage)`,
        )
        .run({ ...row, alert_stage: deferred ? 0 : 1 });
    } catch (err) {
      if (input.idempotencyKey && isUniqueViolation(err)) {
        const existing = ctx.db
          .prepare("SELECT * FROM requests WHERE session_id = ? AND idempotency_key = ?")
          .get(input.sessionId, input.idempotencyKey) as RawRow | undefined;
        if (existing) {
          if (existing.sql !== input.sql) {
            throw new StoreError(
              "IDEMPOTENCY_MISMATCH",
              "This idempotency_key was already used for a different statement.",
            );
          }
          return { request: toRequest(existing), created: false, deferred: false };
        }
      }
      throw err;
    }
    logAudit(ctx, {
      requestId: row.id,
      event: "submitted",
      toState: "pending",
      sessionId: row.session_id,
      sqlDigest: digest(row.sql),
    });
    return { request: toRequest(row), created: true, deferred };
  });
  return run.immediate();
}

/** Claim the oldest pending proposal under a fresh lease (non-destructive). */
export function claimNext(
  ctx: StoreContext,
  pluginId: string,
  leaseMs: number,
  connection: string | null = null,
): GatekeeperRequest | null {
  const claim = ctx.db.transaction((): GatekeeperRequest | null => {
    sweep(ctx);
    // Offer a proposal only if it is unstamped or stamped with the plugin's
    // current connection, so a query submitted for one database never runs on
    // another after a connection switch.
    const oldest = ctx.db
      .prepare(
        `SELECT * FROM requests
             WHERE state = 'pending' AND (connection IS NULL OR connection = ?)
           ORDER BY created_at ASC LIMIT 1`,
      )
      .get(connection) as RawRow | undefined;
    if (!oldest) {
      return null;
    }
    const now = ctx.now();
    const leaseId = token("lease");
    // Conditional on state so a concurrent claim in another process is never
    // overwritten (IMMEDIATE below already serializes; this is the guard).
    const info = ctx.db
      .prepare(
        `UPDATE requests
             SET state = 'leased', lease_id = ?, lease_expires_at = ?, plugin_id = ?
           WHERE id = ? AND state = 'pending'`,
      )
      .run(leaseId, now + leaseMs, pluginId, oldest.id);
    if (info.changes !== 1) {
      return null;
    }
    logAudit(ctx, {
      requestId: oldest.id,
      event: "claimed",
      fromState: "pending",
      toState: "leased",
      pluginId,
    });
    return toRequest({
      ...oldest,
      state: "leased",
      lease_id: leaseId,
      lease_expires_at: now + leaseMs,
      plugin_id: pluginId,
    });
  });
  // BEGIN IMMEDIATE takes the write lock up front, so the read-then-write is
  // not racy across processes.
  return claim.immediate();
}

/** Extend a held lease; the plugin calls this while a card stays open. */
export function renewLease(
  ctx: StoreContext,
  id: string,
  leaseId: string,
  leaseMs: number,
): GatekeeperRequest {
  const row = requireLease(ctx, id, leaseId);
  const now = ctx.now();
  // Never shortened, whatever the clock did: a host may already hold the later deadline.
  const renewed = ctx.db
    .prepare(
      `UPDATE requests SET lease_expires_at = MAX(lease_expires_at, ?)
           WHERE id = ? AND lease_id = ? AND state IN ('leased', 'executing') AND lease_expires_at >= ?
         RETURNING lease_expires_at`,
    )
    .get(now + leaseMs, id, leaseId, now) as { lease_expires_at: number } | undefined;
  if (!renewed) {
    throw new StoreError("LEASE_CONFLICT", `Lease on request ${id} changed concurrently`);
  }
  return { ...row, leaseExpiresAt: renewed.lease_expires_at };
}

/** Mark execution started (before runQuery) so a crash is recoverable. */
export function recordEvaluation(
  ctx: StoreContext,
  id: string,
  leaseId: string,
  evaluation: import("@gatekeeper/shared").AutoEvaluation,
): void {
  const row = requireLease(ctx, id, leaseId);
  if (row.state !== "leased") throw new StoreError("INVALID_STATE", "Not awaiting approval");
  ctx.db
    .prepare("UPDATE requests SET policy_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...((row.policy as object) ?? {}), evaluation }), id);
}

export function markExecuting(
  ctx: StoreContext,
  id: string,
  leaseId: string,
  approval?: import("@gatekeeper/shared").ApprovalAttribution,
  // Replaces any earlier attempt's record, even with none: a withdrawn attempt's analysis
  // does not describe this approval.
  sensitivity?: import("@gatekeeper/shared").SensitivityRecord,
  // Unlike the flags, never replaced: an earlier attempt's load check alert still happened.
  heavy = false,
): GatekeeperRequest & { attemptId: string } {
  const row = requireLease(ctx, id, leaseId);
  if (row.state !== "leased") {
    throw new StoreError("INVALID_STATE", `Cannot execute from state ${row.state}`);
  }
  const now = ctx.now();
  const attemptId = token("attempt");
  ctx.db.transaction(() => {
    const info = ctx.db
      .prepare(
        `UPDATE requests SET state = 'executing', policy_json = ?, attempt_id = ?
             WHERE id = ? AND lease_id = ? AND state = 'leased' AND lease_expires_at >= ?`,
      )
      .run(
        JSON.stringify({
          ...((row.policy as object) ?? {}),
          approval: approval ?? { source: "human" },
          sensitivity,
          ...(heavy ? { heavy: true } : {}),
        }),
        attemptId,
        id,
        leaseId,
        now,
      );
    if (info.changes !== 1) {
      throw new StoreError("LEASE_CONFLICT", `Request ${id} changed concurrently`);
    }
    logAudit(ctx, {
      requestId: id,
      event: "executing",
      fromState: "leased",
      toState: "executing",
    });
  })();
  return { ...row, state: "executing", attemptId };
}

// Only the executing plugin calls this when its final checks stopped SQL before runQuery.
export function withdrawExecution(ctx: StoreContext, id: string, leaseId: string): void {
  const row = requireLease(ctx, id, leaseId);
  if (row.state !== "executing") throw new StoreError("INVALID_STATE", "Not executing");
  ctx.db
    .prepare(
      "UPDATE requests SET state = 'leased', attempt_id = NULL WHERE id = ? AND lease_id = ? AND state = 'executing'",
    )
    .run(id, leaseId);
  logAudit(ctx, {
    requestId: id,
    event: "execution_withdrawn",
    fromState: "executing",
    toState: "leased",
  });
}

/** Resolve a leased/executing request to its terminal state. */
export function resolve(
  ctx: StoreContext,
  id: string,
  leaseId: string,
  outcome: Outcome,
  autoHold?: import("@gatekeeper/shared").AutoHold,
  sensitivity?: import("@gatekeeper/shared").SensitivityRecord,
  heavy = false,
): GatekeeperRequest {
  const row = requireLease(ctx, id, leaseId);
  const prior = row.policy as { sensitivity?: unknown } | null;
  // While executing, the /executing record describes this approval and later analysis must not
  // replace it. From leased (a rejection, or after a withdrawn attempt) this result's applies.
  const replace = row.state !== "executing" && Boolean(sensitivity || prior?.sensitivity);
  const declinedBy = outcome.status === "rejected" ? outcome.declinedBy : undefined;
  const reasonTyped = outcome.status === "rejected" && outcome.reasonTyped === true;
  const policy =
    autoHold || replace || declinedBy || heavy
      ? {
          ...(prior ?? {}),
          ...(autoHold ? { autoHold } : {}),
          ...(replace ? { sensitivity } : {}),
          ...(declinedBy ? { declinedBy } : {}),
          ...(reasonTyped ? { reasonTyped } : {}),
          ...(heavy ? { heavy: true } : {}),
        }
      : row.policy;
  const state: RequestState =
    outcome.status === "approved"
      ? "approved"
      : outcome.status === "rejected"
        ? "rejected"
        : "failed";
  const result =
    outcome.status === "approved"
      ? {
          rows: outcome.rows,
          fields: outcome.fields,
          truncated: outcome.truncated ?? false,
          // null stays null: a host that cut its rows knows no total.
          rowCount: outcome.rowCount === undefined ? outcome.rows.length : outcome.rowCount,
          ...(outcome.affectedRows !== undefined ? { affectedRows: outcome.affectedRows } : {}),
        }
      : outcome.status === "rejected"
        ? { reason: outcome.reason ?? null }
        : { error: outcome.error };
  const now = ctx.now();
  ctx.db.transaction(() => {
    const info = ctx.db
      .prepare(
        `UPDATE requests SET state = ?, result_json = ?, policy_json = ?, decided_at = ?, lease_id = NULL, lease_expires_at = NULL,
               row_count = ?, affected_rows = ?, attempt_id = NULL
             WHERE id = ? AND lease_id = ? AND state IN ('leased', 'executing') AND lease_expires_at >= ?`,
      )
      .run(
        state,
        JSON.stringify(result),
        policy == null ? null : JSON.stringify(policy),
        now,
        // -1 when the host cut the rows: knownCount reads it as unknown, so the history never
        // parses the rows to learn that, here or in an older server.
        "rowCount" in result ? (result.rowCount ?? -1) : null,
        "affectedRows" in result ? result.affectedRows : null,
        id,
        leaseId,
        now,
      );
    if (info.changes !== 1) {
      throw new StoreError("LEASE_CONFLICT", `Request ${id} changed concurrently`);
    }
    // In the decision's own transaction, so a decided request never loses rows it was sent with.
    if (outcome.status === "approved" && outcome.archive) {
      ctx.db
        .prepare("INSERT INTO results (request_id, payload, created_at) VALUES (?, ?, ?)")
        .run(id, outcome.archive, now);
    }
    logAudit(ctx, {
      requestId: id,
      event: state,
      fromState: row.state,
      toState: state,
      detail:
        outcome.status === "approved"
          ? "rowCount" in result && result.rowCount !== null
            ? `${result.rowCount} rows`
            : null
          : outcome.status === "rejected"
            ? (outcome.reason ?? null)
            : outcome.error,
    });
  })();
  return { ...row, state, result, policy, decidedAt: now, leaseId: null, leaseExpiresAt: null };
}

/** Withdraw a request the agent no longer wants (owner-checked). */
export function cancel(ctx: StoreContext, id: string, sessionId: string): GatekeeperRequest {
  const row = getForSession(ctx, id, sessionId);
  if (row.state !== "pending" && row.state !== "leased") {
    throw new StoreError("INVALID_STATE", `Cannot cancel from state ${row.state}`);
  }
  const now = ctx.now();
  ctx.db.transaction(() => {
    const info = ctx.db
      .prepare(
        `UPDATE requests SET state = 'cancelled', decided_at = ?, lease_id = NULL, lease_expires_at = NULL
             WHERE id = ? AND session_id = ? AND state IN ('pending', 'leased')`,
      )
      .run(now, id, sessionId);
    if (info.changes !== 1) {
      throw new StoreError("INVALID_STATE", `Request ${id} changed concurrently`);
    }
    logAudit(ctx, {
      requestId: id,
      event: "cancelled",
      fromState: row.state,
      toState: "cancelled",
    });
  })();
  return { ...row, state: "cancelled", decidedAt: now, leaseId: null, leaseExpiresAt: null };
}

export function get(ctx: StoreContext, id: string): GatekeeperRequest | null {
  const row = ctx.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as RawRow | undefined;
  return row ? toRequest(row) : null;
}

export function getForSession(ctx: StoreContext, id: string, sessionId: string): GatekeeperRequest {
  const row = get(ctx, id);
  if (!row) {
    throw new StoreError("NOT_FOUND", `Unknown request ${id}`);
  }
  if (row.sessionId !== sessionId) {
    throw new StoreError("NOT_OWNER", `Request ${id} belongs to another session`);
  }
  return row;
}

// Lightweight status of the session's in-flight and recently-decided requests
// (states only), so an agent can poll all its proposals in one call.
export function listSessionRequests(
  ctx: StoreContext,
  sessionId: string,
): { id: string; intent: string | null; state: RequestState }[] {
  const cutoff = ctx.now() - ctx.resultTtl;
  return ctx.db
    .prepare(
      `SELECT id, intent, state FROM requests
           WHERE session_id = @sessionId
             AND (state IN ('pending', 'leased', 'executing') OR decided_at >= @cutoff)
           ORDER BY created_at ASC`,
    )
    .all({ sessionId, cutoff }) as { id: string; intent: string | null; state: RequestState }[];
}

// A reopened plugin re-adopts the proposals this pluginId still holds under a
// live lease, so the fresh tab shows them at once instead of waiting out the lease.
export function listInflight(
  ctx: StoreContext,
  pluginId: string,
  connection: string | null,
): GatekeeperRequest[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM requests
           WHERE state = 'leased' AND plugin_id = @pluginId AND lease_expires_at > @now
             AND (connection IS NULL OR connection = @connection)
           ORDER BY created_at ASC`,
    )
    .all({ pluginId, connection, now: ctx.now() }) as RawRow[];
  return rows.map(toRequest);
}

// Expired leases return to pending; a lease that expired mid-execution fails
// as execution_unknown, because the query may already have run.
export function sweepLeases(ctx: StoreContext, now = ctx.now()): void {
  const reoffered = ctx.db
    .prepare(
      "UPDATE requests SET state = 'pending', lease_id = NULL, lease_expires_at = NULL, plugin_id = NULL WHERE state = 'leased' AND lease_expires_at < ? RETURNING id",
    )
    .all(now) as { id: string }[];
  for (const row of reoffered) {
    logAudit(ctx, {
      requestId: row.id,
      event: "lease_expired",
      fromState: "leased",
      toState: "pending",
    });
  }
  const unknown = ctx.db
    .prepare(
      "UPDATE requests SET state = 'failed', result_json = ?, decided_at = ?, lease_id = NULL, lease_expires_at = NULL, attempt_id = NULL WHERE state = 'executing' AND lease_expires_at < ? RETURNING id",
    )
    .all(JSON.stringify({ error: "execution_unknown" }), now, now) as { id: string }[];
  for (const row of unknown) {
    logAudit(ctx, {
      requestId: row.id,
      event: "execution_unknown",
      fromState: "executing",
      toState: "failed",
    });
  }
}

export function sweep(ctx: StoreContext): void {
  const now = ctx.now();
  sweepLeases(ctx, now);
  const expired = ctx.db
    .prepare(
      "UPDATE requests SET state = 'expired', decided_at = ? WHERE state = 'pending' AND expires_at < ? RETURNING id",
    )
    .all(now, now) as { id: string }[];
  for (const row of expired) {
    logAudit(ctx, {
      requestId: row.id,
      event: "expired",
      fromState: "pending",
      toState: "expired",
    });
  }
  // Read scalar metadata only. Purging data must not erase the decision's counts,
  // and a transaction prevents another broker from recording the same purge twice.
  ctx.db.transaction(() => {
    // Rows nested past SQLite's 1000-level JSON cap would fail this whole SELECT on every
    // sweep; such a result is still purged, with unknown counts.
    const expiredResults = ctx.db
      .prepare(`
      SELECT id,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.rowCount') END AS row_count,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.affectedRows') END AS affected_rows,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.truncated') END AS truncated,
        CASE WHEN json_valid(result_json) THEN CASE WHEN json_type(result_json, '$.rows') = 'array'
          THEN json_array_length(result_json, '$.rows') END END AS returned_count
      FROM requests WHERE state = 'approved' AND decided_at IS NOT NULL AND decided_at < ?
        AND result_json GLOB '{"rows":*'
    `)
      .all(now - ctx.resultTtl) as {
      id: string;
      row_count: unknown;
      affected_rows: unknown;
      truncated: unknown;
      returned_count: unknown;
    }[];
    const update = ctx.db.prepare("UPDATE requests SET result_json = ? WHERE id = ?");
    for (const row of expiredResults) {
      // Cut rows with no count are a prefix, so their length is no total.
      const rowCount =
        knownCount(row.row_count) ?? (row.truncated === 1 ? null : knownCount(row.returned_count));
      const affectedRows = knownCount(row.affected_rows);
      update.run(
        JSON.stringify({
          purged: true,
          ...(rowCount !== null ? { rowCount } : {}),
          ...(affectedRows !== null ? { affectedRows } : {}),
        }),
        row.id,
      );
      logAudit(ctx, {
        requestId: row.id,
        event: "result_purged",
        fromState: "approved",
        toState: "approved",
      });
    }
  })();

  // Human-facing history is indefinite. Only technical events and sessions that
  // cannot supply attribution to any retained request are eligible for cleanup.
  const cutoff = now - ctx.retention;
  ctx.db.prepare("DELETE FROM audit WHERE ts < ?").run(cutoff);
  ctx.db
    .prepare(`DELETE FROM sessions WHERE last_seen < ?
    AND NOT EXISTS (SELECT 1 FROM requests WHERE requests.session_id = sessions.session_id)`)
    .run(cutoff);
}

export function requireLease(ctx: StoreContext, id: string, leaseId: string): GatekeeperRequest {
  const row = get(ctx, id);
  if (!row) {
    throw new StoreError("NOT_FOUND", `Unknown request ${id}`);
  }
  if (row.leaseId !== leaseId) {
    throw new StoreError("LEASE_CONFLICT", `Lease ${leaseId} does not hold request ${id}`);
  }
  // Refuse an expired lease even before the sweep re-offers it, so a stalled
  // holder cannot mark executing or resolve on a lease it has effectively lost.
  if (row.leaseExpiresAt !== null && row.leaseExpiresAt < ctx.now()) {
    throw new StoreError("LEASE_CONFLICT", `Lease ${leaseId} on request ${id} has expired`);
  }
  return row;
}
