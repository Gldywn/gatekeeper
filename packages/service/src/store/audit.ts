import { z } from "zod";
import { MAX_INPUT } from "../protocol.js";
import type { StoreContext } from "./db.js";
import { knownCount, outcomeFacts, type RawAudit, toAudit } from "./rows.js";
import type { ActivityEntry, AuditEntry, Destination, RequestState } from "./types.js";

// Read back from policy_json. A malformed record reads as not recorded, never as an all-clear.
const legacyRecord = z.object({
  pii: z.boolean(),
  value: z.boolean(),
  client: z.boolean(),
});
const id = z.string().min(1);
const sensitivityRecord = z
  .object({
    marks: z.array(z.enum(["personal_data", "client_data"])),
    check: z
      .object({
        model: id,
        name: z.string().min(1),
        policy: id,
        concerns: z.array(id).nullable(),
        reason: z.literal("size").optional(),
      })
      .optional(),
  })
  .or(legacyRecord);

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

export function readAudit(ctx: StoreContext, requestId: string): AuditEntry[] {
  const rows = ctx.db
    .prepare("SELECT * FROM audit WHERE request_id = ? ORDER BY id ASC")
    .all(requestId) as RawAudit[];
  return rows.map(toAudit);
}

/** Where an older page of the activity view starts: strictly after this entry in
 *  newest-first order. An ordering boundary only; the entry need not still exist. */
export interface ActivityCursor {
  decidedAt: number;
  id: string;
}

export const ACTIVITY_SCOPE =
  "decided_at IS NOT NULL AND released = 1 AND profile_id = @profileId AND destination_revision = @destinationRevision";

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
    sensitivity: sensitivityRecord.safeParse(policy?.sensitivity).data,
    kept: ran && row.kept === 1,
    declinedBy:
      row.state === "rejected" && policy?.declinedBy === "human" ? ("human" as const) : undefined,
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

/** A saved profile's released decisions, newest first, with counts but never result rows. */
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
      destinationRevision: destination.destinationRevision,
      limit,
      ...(before ? { beforeAt: before.decidedAt, beforeId: before.id } : {}),
    }) as ActivityRow[];
  return rows.map(activity);
}

/** An entry as the window shows it, with what the agent received. */
export function historyItem(ctx: StoreContext, destination: Destination, entry: ActivityEntry) {
  const meta = ctx.db
    .prepare(`SELECT json_extract(policy_json,'$.sentCount') AS sentCount,
      json_extract(policy_json,'$.sharedAt') AS sharedAt,
      withheld IS NOT NULL AND decided_at IS NOT NULL AND result_json IS NULL AS unshared,
      json_extract(policy_json,'$.truncated') AS truncated
      FROM requests WHERE destination_revision=? AND id=? AND released=1 AND profile_id=?`)
    .get(destination.destinationRevision, entry.id, destination.profileId) as
    | {
        sentCount: number | null;
        truncated: number | null;
        unshared: number;
        sharedAt: number | null;
      }
    | undefined;
  if (!meta) throw Error();
  return {
    ...entry,
    sentCount: meta.sentCount,
    ...(meta.sharedAt !== null ? { sharedAt: meta.sharedAt } : meta.unshared && { shared: false }),
    truncated: meta.truncated === 1,
  };
}

/** Requests of one conversation, open ones included. What does not fit is left to ask again. */
export function listRequests(
  ctx: StoreContext,
  profileId: string,
  conversation: string,
  ids: string[],
) {
  // Compare with the current destination, as in history. A conversation keeps its original one.
  const destination = ctx.db
    .prepare(
      "SELECT profile_id AS profileId, destination_revision AS destinationRevision FROM profiles WHERE profile_id=?",
    )
    .get(profileId) as Destination | undefined;
  if (!destination) return [];
  const read =
    ctx.db.prepare(`${ACTIVITY_COLUMNS} FROM requests r JOIN sessions s USING (session_id)
    WHERE r.id=? AND s.conversation_id=? AND r.profile_id=? AND r.destination_revision=?`);
  let room = MAX_INPUT - 256;
  const items = [];
  for (const id of ids) {
    const row = read.get(id, conversation, profileId, destination.destinationRevision) as
      | ActivityRow
      | undefined;
    if (!row) continue;
    const item = historyItem(ctx, destination, activity(row));
    room -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (room < 0) break;
    items.push(item);
  }
  return items;
}

// Exports share the list's scalar outcome projection. A model decision in the stored
// policy can also hold private reservation details, so only export the attribution.
export function exportReader(ctx: StoreContext, { profileId, destinationRevision }: Destination) {
  const read = ctx.db.prepare(`${ACTIVITY_COLUMNS}
    FROM requests r LEFT JOIN sessions s ON s.session_id = r.session_id
    WHERE r.id = @id AND ${ACTIVITY_SCOPE}`);
  return (id: string): import("@gatekeeper/shared").ActivityEntry => {
    const row = read.get({ profileId, destinationRevision, id }) as ActivityRow | undefined;
    if (!row) throw Error();
    const { verdict: _verdict, approval, ...entry } = activity(row);
    return {
      ...entry,
      approval:
        approval?.source === "automatic" || approval?.source === "human"
          ? {
              source: approval.source,
              ...(approval.confirmed === true && { confirmed: true }),
              ...(approval.source === "human" &&
                approval.withoutAutoStop === true && { withoutAutoStop: true }),
            }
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
           AND r.profile_id = ? AND r.destination_revision=?`,
    )
    .get(requestId, destination.profileId, destination.destinationRevision) as
    | { payload: Buffer }
    | undefined;
  return row?.payload ?? null;
}
