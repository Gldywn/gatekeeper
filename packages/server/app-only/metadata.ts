import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_WAIT_MS } from "../src/config.js";
import { connectionScopeKey, sanitizeConnection } from "../src/connection.js";
import { type SchemaFilter, schemaPayload } from "../src/mcp.js";
import { sanitizeSchema } from "../src/schema.js";
import { queueTransaction, type StoreContext } from "../src/store/db.js";
import { bindTarget, expireMetadata } from "./queue.js";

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
  target: string,
  filter?: SchemaFilter,
) {
  return queueTransaction(ctx, () => {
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
        target,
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
  const conn =
    result &&
    sanitizeConnection(
      {
        databaseName: result.databaseName,
        schema: result.schema,
        databaseType: "postgresql",
        connectionName: rows[0].target,
        readOnly: true,
        mode: "read",
      },
      result.capturedAt,
    );
  const snap =
    conn && result?.tables && rows[0].schema_access
      ? sanitizeSchema(
          {
            ...result,
            access: true,
            connectionName: conn.connectionName,
            scope: connectionScopeKey(conn),
            excludedSchemas: ["pg_catalog", "information_schema"],
          },
          conn.capturedAt,
        )
      : null;
  for (const row of rows) {
    let answer: unknown = null;
    if (conn && conn.capturedAt <= ctx.now() && ctx.now() - conn.capturedAt <= MAX_WAIT_MS) {
      if (!row.filter) answer = conn;
      else if (snap && row.schema_access) {
        const payload = schemaPayload(snap, conn, ctx.now(), JSON.parse(row.filter)) as {
          available: boolean;
          hint?: string;
        };
        if (payload.available) {
          if (payload.hint)
            payload.hint = payload.hint.replaceAll("get_schema", "get_targeted_schema");
          answer = payload;
        }
      }
    }
    write.run(JSON.stringify(answer), row.id);
  }
  return {};
}

export function finishMetadata(
  ctx: StoreContext,
  id: string,
  session: string,
  registration: string,
) {
  const row = ctx.db
    .prepare(`SELECT answer,filter,schema_access FROM current_metadata WHERE id=?
 AND session_id=? AND registration_id=? AND allowed AND expires>?`)
    .get(id, session, registration, ctx.now()) as
    | { answer: string | null; filter: string | null; schema_access: number }
    | undefined;
  forget(ctx, id);
  if (!row || (row.filter && !row.schema_access) || !row.answer) return null;
  const result = JSON.parse(row.answer);
  if (result?.end) return result;
  return result && result.capturedAt <= ctx.now() && ctx.now() - result.capturedAt <= MAX_WAIT_MS
    ? result
    : null;
}
