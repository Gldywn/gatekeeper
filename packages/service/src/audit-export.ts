import { z } from "zod";
import { type ActivityRef, activityFile } from "../../ui/src/render/activity-export.js";
import { MAX_INPUT } from "./protocol.js";
import { ACTIVITY_SCOPE, exportReader } from "./store/audit.js";
import type { StoreContext } from "./store/db.js";
import type { Destination } from "./store/types.js";

const instant = z.number().int().safe();
const ranges = z
  .array(z.tuple([instant, instant]))
  .nonempty()
  .refine((list) =>
    list.every(([start, end], i) => start < end && (!i || list[i - 1][1] <= start)),
  );
const token = z.string().uuid();
export const auditInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("days") }).strict(),
  z.object({ kind: z.literal("count"), ranges }).strict(),
  z
    .object({
      kind: z.literal("file"),
      ranges,
      format: z.enum(["md", "csv", "json"]),
      locale: z.string().min(1).max(128),
      timeZone: z.string().min(1).max(128),
      queries: z.number().int().positive(),
      token,
    })
    .strict(),
  z.object({ kind: z.literal("next"), token }).strict(),
  z.object({ kind: z.literal("stop"), token }).strict(),
]);

// One index range per run of consecutive days. A session can span several runs.
const selection = `FROM json_each(@ranges) days CROSS JOIN requests
  WHERE ${ACTIVITY_SCOPE} AND decided_at >= days.value ->> 0 AND decided_at < days.value ->> 1`;

// Even a single statement can grow past the control frame after escaping.
// Bound each reply independently and let the host renew leases between chunks.
function* chunks(file: Generator<string>) {
  const size = Math.floor((MAX_INPUT - 128) / 6);
  let start = performance.now();
  let data = "";
  for (const part of file) {
    data += part;
    while (data.length >= size) {
      const cut = /[\ud800-\udbff]/.test(data[size - 1]) ? size - 1 : size;
      yield data.slice(0, cut);
      data = data.slice(cut);
      start = performance.now();
    }
    if (data && performance.now() - start >= 40) {
      yield data;
      data = "";
      start = performance.now();
    }
  }
  if (data) yield data;
}

export function auditExport(ctx: StoreContext) {
  // One window, one save. A reader cannot continue a replaced file or change its profile.
  let current:
    | (Destination & { activation: string | null; token: string; file: Generator<string> })
    | undefined;
  return ({ profileId, destinationRevision }: Destination, input: z.infer<typeof auditInput>) => {
    const connection = ctx.db
      .prepare(
        "SELECT activation,name,tag,read_only AS readOnly FROM profiles WHERE profile_id=? AND destination_revision=?",
      )
      .get(profileId, destinationRevision) as
      | { activation: string | null; name: string; tag: string | null; readOnly: number }
      | undefined;
    if (!connection) return null;
    if (input.kind === "days") {
      const days = ctx.db
        .prepare(`SELECT max(decided_at) AS ts, count(*) AS queries,
        count(DISTINCT session_id) AS sessions FROM requests WHERE ${ACTIVITY_SCOPE}
        GROUP BY date(decided_at / 1000, 'unixepoch','localtime') ORDER BY ts DESC`)
        .all({ profileId, destinationRevision });
      return Buffer.byteLength(JSON.stringify(days)) <= MAX_INPUT ? days : null;
    }
    if (input.kind === "count") {
      return ctx.db
        .prepare(`SELECT count(*) AS queries, count(DISTINCT session_id) AS sessions ${selection}`)
        .get({ profileId, destinationRevision, ranges: JSON.stringify(input.ranges) });
    }
    if (input.kind === "file") {
      const refs = ctx.db
        .prepare(`SELECT requests.id, created_at AS createdAt, decided_at AS decidedAt,
        session_id AS sessionId, state,
        CASE WHEN state='failed' AND json_valid(result_json) THEN json_extract(result_json,'$.error') END AS error
        ${selection} ORDER BY decided_at DESC, requests.id DESC`)
        .all({
          profileId,
          destinationRevision,
          ranges: JSON.stringify(input.ranges),
        }) as ActivityRef[];
      if (refs.length !== input.queries) return null;
      current = {
        profileId,
        destinationRevision,
        activation: connection.activation,
        token: input.token,
        file: chunks(
          activityFile(
            input.format,
            refs,
            connection,
            exportReader(ctx, { profileId, destinationRevision }),
            input,
          ),
        ),
      };
    }
    if (
      !current ||
      current.activation !== connection.activation ||
      current.token !== input.token ||
      current.profileId !== profileId ||
      current.destinationRevision !== destinationRevision
    )
      return null;
    const job = current;
    current = undefined;
    if (input.kind === "stop") return {};
    const part = job.file.next();
    if (part.done) return { done: true };
    current = job;
    return { data: part.value };
  };
}
