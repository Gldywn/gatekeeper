import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_WAIT_MS } from "./config.js";
import { issueReference, verifyReference } from "./preparation.js";
import { type AskBinding, bindTarget, currentMode, expireMetadata } from "./queue.js";
import { sanitizeSchema } from "./schema.js";
import { type ConnectionInfo, type SchemaFilter, schemaPayload } from "./schema-payload.js";
import { notifyDecision, queueTransaction, type StoreContext } from "./store/db.js";
import type { Destination } from "./store/types.js";

export const collected = z
  .object({
    command: z.literal("collected"),
    batch: z.string().uuid(),
    profileId: z.string(),
    destinationRevision: z.string(),
    result: z
      .object({
        databaseName: z.string().max(512),
        schema: z.string().max(512).nullable(),
        capturedAt: z.number().int().positive(),
        tables: z.array(z.unknown()).optional(),
        complete: z.boolean().optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export function requestMetadata(
  ctx: StoreContext,
  session: string,
  registration: string,
  target: string | AskBinding,
  filter?: SchemaFilter,
  databaseRef?: string,
) {
  return queueTransaction(ctx, () => {
    if (filter && typeof target === "string")
      verifyReference(ctx, session, registration, target, databaseRef);
    const bound = bindTarget(ctx, registration, session, target);
    if (
      !bound ||
      (ctx.db
        .prepare("SELECT count(*) FROM metadata WHERE session_id=?")
        .pluck()
        .get(session) as number) >= ctx.maxPending
    )
      throw Error();
    const id = randomUUID();
    ctx.db
      .prepare(
        `INSERT INTO metadata(id,session_id,generation,target,filter,expires) VALUES (?,?,?,?,?,?)`,
      )
      .run(
        id,
        session,
        bound.generation,
        bound.label,
        filter ? JSON.stringify(filter) : null,
        ctx.now() + MAX_WAIT_MS,
      );
    return id;
  });
}

export function forget(ctx: StoreContext, id: string) {
  expireMetadata(ctx);
  ctx.db.prepare("DELETE FROM metadata WHERE id=?").run(id);
}

export function waitingMetadata(ctx: StoreContext, id: string) {
  return !!ctx.db
    .prepare(`SELECT 1 FROM current_metadata WHERE id=? AND expires>? AND answer IS NULL
 AND (NOT allowed OR filter IS NULL OR schema_access)`)
    .get(id, ctx.now());
}

// Let newly granted callers join an outstanding collection. Losing the last
// grant invalidates the batch, even when the same access is immediately granted again.
export function collect(ctx: StoreContext, checking: string[] = []) {
  const now = ctx.now();
  const next = ctx.db
    .prepare(`WITH live AS (
      SELECT * FROM current_metadata WHERE allowed AND expires>? AND answer IS NULL
      AND (filter IS NULL OR schema_access) AND profile_id NOT IN (SELECT value FROM json_each(?))
    ), active AS (
      SELECT profile_id,destination_revision,batch,max(filter IS NOT NULL) AS scanning
      FROM live WHERE batch IS NOT NULL GROUP BY profile_id,destination_revision,batch
    )
    SELECT m.profile_id AS profileId,m.destination_revision AS destinationRevision,a.batch,
      coalesce(a.scanning,max(m.filter IS NOT NULL)) AS structure
    FROM live m LEFT JOIN active a USING(profile_id,destination_revision)
    WHERE m.batch IS NULL AND (a.batch IS NULL OR a.scanning OR m.filter IS NULL)
    GROUP BY m.profile_id,m.destination_revision,a.batch ORDER BY min(m.expires) LIMIT 1`)
    .get(now, JSON.stringify(checking)) as
    | { profileId: string; destinationRevision: string; structure: number; batch: string | null }
    | undefined;
  if (!next) return {};
  const batch = next.batch ?? randomUUID();
  ctx.db
    .prepare(`UPDATE metadata SET batch=? WHERE id IN (SELECT id FROM current_metadata
      WHERE profile_id=? AND destination_revision=? AND expires>? AND allowed AND answer IS NULL
      AND batch IS NULL AND (filter IS NULL OR (schema_access AND ?)))`)
    .run(batch, next.profileId, next.destinationRevision, now, next.structure);
  return next.batch ? {} : { ...next, batch, structure: !!next.structure };
}

export function complete(ctx: StoreContext, input: z.infer<typeof collected>) {
  const { result, batch, profileId, destinationRevision } = input;
  const rows = ctx.db
    .prepare(`SELECT id,target,filter,schema_access FROM current_metadata WHERE batch=?
 AND profile_id=? AND destination_revision=? AND allowed AND expires>? AND answer IS NULL`)
    .all(batch, profileId, destinationRevision, ctx.now()) as {
    id: string;
    target: string;
    filter: string | null;
    schema_access: number;
  }[];
  if (!rows.length) return null;
  const write = ctx.db.prepare("UPDATE metadata SET answer=? WHERE id=?");
  const conn: ConnectionInfo | null = result && {
    connectionName: rows[0].target,
    databaseType: "postgresql",
    databaseName: result.databaseName,
    schema: result.schema,
    // Both are set at delivery, from the app's own controls.
    readOnly: true,
    mode: "read",
    capturedAt: result.capturedAt,
  };
  const { tables, complete } = result ?? {};
  const schema = tables && rows[0].schema_access ? sanitizeSchema({ tables, complete }) : null;
  for (const row of rows) {
    let answer: unknown = null;
    if (conn && conn.capturedAt <= ctx.now() && ctx.now() - conn.capturedAt <= MAX_WAIT_MS) {
      if (!row.filter) answer = conn;
      else if (schema && row.schema_access)
        answer = schemaPayload(schema, conn, JSON.parse(row.filter));
    }
    write.run(JSON.stringify(answer), row.id);
  }
  notifyDecision(ctx);
  return {};
}

export function finishMetadata(
  ctx: StoreContext,
  id: string,
  session: string,
  registration: string,
) {
  const row = ctx.db
    .prepare(`SELECT m.generation,m.answer,m.filter,m.schema_access,p.read_only,m.profile_id AS profileId,
 m.destination_revision AS destinationRevision FROM current_metadata m
 JOIN profiles p USING (profile_id, destination_revision) WHERE m.id=?
 AND m.session_id=? AND m.registration_id=? AND m.allowed AND m.expires>?`)
    .get(id, session, registration, ctx.now()) as
    | (Destination & {
        generation: string;
        answer: string | null;
        filter: string | null;
        schema_access: number;
        read_only: number;
      })
    | undefined;
  forget(ctx, id);
  if (row?.filter && !row.schema_access) return { end: "schemaOff" };
  if (!row?.answer) return null;
  const result = JSON.parse(row.answer);
  if (result?.end) return result;
  if (!result || result.capturedAt > ctx.now() || ctx.now() - result.capturedAt > MAX_WAIT_MS)
    return null;
  // The app's controls as they are at delivery, never the database's privileges.
  if (!row.filter)
    Object.assign(result, {
      databaseRef: issueReference(ctx, session, row.generation),
      readOnly: !!row.read_only,
      mode: currentMode(ctx, row)?.mode ?? "read",
    });
  return result;
}
