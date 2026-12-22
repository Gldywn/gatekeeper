import { z } from "zod";
import { autoHoldRecord } from "../hold.js";
import type { StoreContext } from "./db.js";
import { knownCount, outcomeFacts, type RawAudit, toAudit } from "./rows.js";
import type { ActivityEntry, AuditEntry, Destination, RequestState } from "./types.js";

// Parsed where the plugin posts it and where the trail reads it back, since any broker token
// holder can write policy_json. Unknown keys are stripped, so nothing but the three flags is
// ever stored, and a newer plugin's richer record still lands.
export const sensitivityRecord = z.object({
  pii: z.boolean(),
  value: z.boolean(),
  client: z.boolean(),
});

// Also parsed on the way in and on the way out: any token holder can write policy_json, and an
// unknown value must read as not recorded, never as a person.
export const declinedBy = z.enum(["human", "gate", "load"]);

export function logAudit(
  ctx: StoreContext,
  entry: {
    requestId: string;
    event: string;
    fromState?: string | null;
    toState: string;
    sessionId?: string | null;
    leaseHolder?: string | null;
    sqlDigest?: string | null;
    detail?: string | null;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO audit (ts, request_id, event, from_state, to_state, session_id, lease_holder, sql_digest, detail)
         VALUES (@ts, @request_id, @event, @from_state, @to_state, @session_id, @lease_holder, @sql_digest, @detail)`,
    )
    .run({
      ts: ctx.now(),
      request_id: entry.requestId,
      event: entry.event,
      from_state: entry.fromState ?? null,
      to_state: entry.toState,
      session_id: entry.sessionId ?? null,
      lease_holder: entry.leaseHolder ?? null,
      sql_digest: entry.sqlDigest ?? null,
      detail: entry.detail ?? null,
    });
}

/** Read the append-only audit trail, optionally scoped to one request. */
export function readAudit(ctx: StoreContext, requestId?: string): AuditEntry[] {
  const rows = requestId
    ? ctx.db.prepare("SELECT * FROM audit WHERE request_id = ? ORDER BY id ASC").all(requestId)
    : ctx.db.prepare("SELECT * FROM audit ORDER BY id ASC").all();
  return (rows as RawAudit[]).map(toAudit);
}

/** Where an older page of the activity view starts: strictly after this entry in
 *  newest-first order. An ordering boundary only; the entry need not still exist. */
export interface ActivityCursor {
  decidedAt: number;
  id: string;
}

export const ACTIVITY_SCOPE = "decided_at IS NOT NULL AND released = 1 AND profile_id = @profileId";

const ACTIVITY_COLUMNS = `SELECT r.id, r.created_at, r.decided_at, r.session_id, r.sql, r.intent, r.state, r.policy_json,
           r.verdict, r.access, r.armed_mode,
           s.harness, s.project, s.session_label,
           EXISTS (SELECT 1 FROM results k WHERE k.request_id = r.id) AS kept,
           r.row_count, r.affected_rows,
           CASE WHEN r.row_count IS NULL AND json_valid(r.result_json) THEN json_extract(r.result_json,
             '$.reason', '$.error', '$.rowCount', '$.affectedRows') END AS facts,
           CASE WHEN r.row_count IS NULL AND json_valid(r.result_json)
             THEN CASE json_type(r.result_json, '$.rows')
               WHEN 'array' THEN json_array_length(r.result_json, '$.rows') END END AS rows_length`;

interface ActivityRow {
  id: string;
  created_at: number;
  decided_at: number | null;
  session_id: string;
  sql: string;
  intent: string | null;
  state: RequestState;
  row_count: number | null;
  affected_rows: number | null;
  facts: string | null;
  rows_length: number | null;
  policy_json: string | null;
  harness: string | null;
  project: string | null;
  session_label: string | null;
  kept: number;
  verdict: string | null;
  access: string | null;
  armed_mode: string | null;
}

function activity(row: ActivityRow): ActivityEntry {
  // A result decided by this version carries its counts in columns; only older or unapproved
  // decisions, whose result_json is small or purged, are read through it.
  const facts =
    row.state === "approved" && row.row_count !== null
      ? {
          reason: null,
          error: null,
          rowCount: knownCount(row.row_count),
          affectedRows: knownCount(row.affected_rows),
        }
      : outcomeFacts(row.state, row.facts, row.rows_length);
  const policy = row.policy_json ? JSON.parse(row.policy_json) : undefined;
  const ran = row.state === "approved" || row.state === "failed";
  return {
    id: row.id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    sessionId: row.session_id,
    harness: row.harness,
    project: row.project,
    sessionLabel: row.session_label,
    sql: row.sql,
    intent: row.intent,
    state: row.state,
    reason: facts.reason,
    error: facts.error,
    rowCount: facts.rowCount,
    affectedRows: facts.affectedRows,
    // A withdrawn reservation stays in the policy for learning, but never ran.
    approval: !ran && policy?.approval?.source === "automatic" ? undefined : policy?.approval,
    evaluation: policy?.evaluation,
    // Any token holder can write it: a malformed one reads as not recorded.
    autoHold: autoHoldRecord.safeParse(policy?.autoHold).data,
    // A malformed stored record reads as not recorded, never as an all-clear.
    sensitivity: sensitivityRecord.safeParse(policy?.sensitivity).data,
    kept: ran && row.kept === 1,
    declinedBy:
      row.state === "rejected" ? declinedBy.safeParse(policy?.declinedBy).data : undefined,
    ...(row.state === "rejected" && policy?.declinedBy === "human" && policy?.reasonTyped === true
      ? { reasonTyped: true }
      : {}),
    ...(policy?.heavy === true ? { heavy: true as const } : {}),
    // Null on a request from before these were recorded: unknown, never reclassified.
    verdict: row.verdict,
    access: row.access,
    armedMode: row.armed_mode,
  };
}

/** A saved profile's released, decided requests, newest first, with scalar outcome facts and never
 *  the rows: Recently resolved reads this every few seconds, so counts come from their columns. */
export function listActivity(
  ctx: StoreContext,
  destination: Destination,
  limit = 200,
  before?: ActivityCursor,
): ActivityEntry[] {
  // A row-value bound on the index order before the LIMIT, so an older page is an index
  // range seek however deep it is, never an OFFSET scan.
  const older = before ? "AND (decided_at, id) < (@beforeAt, @beforeId)" : "";
  const rows = ctx.db
    .prepare(
      `WITH recent AS (
         SELECT id, decided_at FROM requests
         WHERE ${ACTIVITY_SCOPE}
           ${older}
         ORDER BY decided_at DESC, id DESC LIMIT @limit
       )
       ${ACTIVITY_COLUMNS}
         FROM recent JOIN requests r ON r.id = recent.id
         LEFT JOIN sessions s ON s.session_id = r.session_id
         ORDER BY r.decided_at DESC, r.id DESC`,
    )
    .all({
      profileId: destination.profileId,
      limit,
      ...(before ? { beforeAt: before.decidedAt, beforeId: before.id } : {}),
    }) as ActivityRow[];
  return rows.map(activity);
}

// Exports share the list's scalar outcome projection. A model decision in the stored
// policy can also hold private reservation details, so only export the attribution.
export function exportReader(ctx: StoreContext, profileId: string) {
  const read = ctx.db.prepare(`${ACTIVITY_COLUMNS}
    FROM requests r LEFT JOIN sessions s ON s.session_id = r.session_id
    WHERE r.id = @id AND ${ACTIVITY_SCOPE}`);
  return (id: string): import("@gatekeeper/shared").ActivityEntry => {
    const row = read.get({ profileId, id }) as ActivityRow | undefined;
    if (!row) throw Error();
    const { verdict: _verdict, evaluation: _evaluation, approval, ...entry } = activity(row);
    return {
      ...entry,
      approval:
        approval?.source === "automatic" || approval?.source === "human"
          ? { source: approval.source, ...(approval.confirmed === true && { confirmed: true }) }
          : undefined,
    };
  };
}

/** The sealed result or database message, under the same scope as the activity view.
 *  Null when none were kept or the request belongs to another profile. */
export function readArchive(
  ctx: StoreContext,
  requestId: string,
  destination: Destination,
): Buffer | null {
  const row = ctx.db
    .prepare(
      `SELECT k.payload FROM results k JOIN requests r ON r.id = k.request_id
         WHERE k.request_id = ? AND r.state IN ('approved','failed') AND r.released = 1
           AND r.profile_id = ?`,
    )
    .get(requestId, destination.profileId) as { payload: Buffer } | undefined;
  return row?.payload ?? null;
}
