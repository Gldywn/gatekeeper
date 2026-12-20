import { createHash, randomUUID } from "node:crypto";
import { toUSVString } from "node:util";
import { z } from "zod";
import {
  type Change,
  type Column,
  key,
  permissions,
  properties,
  type Recommendation,
  type Rules,
} from "./marks.js";
import { profileScope } from "./queue.js";
import { queueTransaction, type StoreContext } from "./store/db.js";
import type { Destination } from "./store/types.js";

const identifier = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => toUSVString(s) === s && !s.includes("\0"));
export const observation = z
  .object({
    revision: z.string().uuid().nullable(),
    heldRevision: z.string().uuid().nullable().optional(),
    columns: z
      .array(z.object({ schema: identifier, table: identifier, column: identifier }).strict())
      .max(32768),
  })
  .strict();
const changes = z
  .array(
    z
      .object({
        schema: identifier,
        table: identifier,
        column: identifier.optional(),
        property: z.enum(properties),
        value: z.boolean(),
      })
      .strict(),
  )
  .min(1)
  .max(50)
  .refine((items) => {
    const seen = new Set(items.map((item) => key(item, item.property)));
    // A column exception needs one unambiguous table baseline.
    return (
      seen.size === items.length &&
      items.every(
        (item) =>
          item.column === undefined ||
          !seen.has(key({ ...item, column: undefined }, item.property)),
      ) &&
      Buffer.byteLength(JSON.stringify(items)) <= 16 * 1024
    );
  }, "Specify each setting once. Propose table defaults and column exceptions separately. Limit changes to 16 KiB.");

export const proposalFields = {
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((s) => toUSVString(s) === s && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s))
    .describe("Explain why in one sentence. Leave out personal data and secrets."),
  changes,
};
const destination = { profileId: identifier, destinationRevision: identifier };
const revision = z.string().uuid().nullable();
const id = z.string().uuid();
export const permissionCommand = z
  .object({
    command: z.literal("permissions"),
    input: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("pending"), after: id.optional() }).strict(),
      z.object({ kind: z.literal("memory"), ...destination, after: id.optional() }).strict(),
      z.object({ kind: z.enum(["forget", "resume", "undo"]), ...destination, id }).strict(),
      z
        .object({
          kind: z.literal("correct"),
          ...destination,
          revision,
          changes,
          requestId: identifier,
          leaseId: identifier,
        })
        .strict(),
      z.object({ kind: z.literal("get"), ...destination }).strict(),
      z.object({ kind: z.literal("save"), ...destination, revision, changes }).strict(),
      z.object({ kind: z.literal("accept"), ...destination, revision, id }).strict(),
      z
        .object({ kind: z.literal("reject"), ...destination, id, mute: z.boolean().optional() })
        .strict(),
    ]),
  })
  .strict();

export function rules({ db }: StoreContext, scope: string): Rules {
  const row = db.prepare("SELECT revision,marks FROM permissions WHERE scope=?").get(scope) as
    | { revision: string; marks: string }
    | undefined;
  return row
    ? { revision: row.revision, marks: JSON.parse(row.marks) }
    : { revision: null, marks: [] };
}

function differences(current: Rules, changes: Change[]) {
  const read = permissions(current.marks);
  return changes.filter((c) => read(c, c.property) !== c.value);
}

export function proposePermissions(
  ctx: StoreContext,
  registration: string,
  target: string,
  reason: string,
  changes: Change[],
) {
  return queueTransaction(ctx, () => {
    const { db } = ctx;
    const grant = db
      .prepare(
        "SELECT generation,scope FROM current_grants WHERE allowed AND registration_id=? AND name=? AND (SELECT count(*) FROM profiles WHERE name=?)=1",
      )
      .get(registration, target, target) as { generation: string; scope: string } | undefined;
    if (!grant) return "Database unavailable.";
    // The displayed differences can shrink when the person saves a setting.
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([reason, changes]))
      .digest("hex");
    if (
      db
        .prepare("SELECT 1 FROM permission_proposals WHERE generation=? AND fingerprint=?")
        .get(grant.generation, fingerprint)
    )
      return { ok: true };
    if (
      (db.prepare("SELECT count(*) FROM permission_proposals").pluck().get() as number) >= 32 ||
      (db
        .prepare("SELECT count(*) FROM permission_proposals WHERE generation=?")
        .pluck()
        .get(grant.generation) as number) >= 4
    )
      return "Too many pending proposals.";
    const delta = differences(rules(ctx, grant.scope), changes);
    if (!delta.length) return { ok: true };
    db.prepare(
      "INSERT INTO permission_proposals(id,generation,reason,changes,fingerprint) VALUES(?,?,?,?,?)",
    ).run(randomUUID(), grant.generation, reason, JSON.stringify(delta), fingerprint);
    return { ok: true };
  });
}

function pending({ db }: StoreContext, scope?: string) {
  const rows = db
    .prepare(
      "SELECT id,scope,profile_id AS profileId,destination_revision AS destinationRevision,registration_id AS registrationId,reason,changes FROM permission_proposals p JOIN current_grants USING(generation) WHERE allowed AND (? IS NULL OR scope=?) ORDER BY p.rowid",
    )
    .all(scope ?? null, scope ?? null) as {
    id: string;
    scope: string;
    profileId: string;
    destinationRevision: string;
    registrationId: string;
    reason: string;
    changes: string;
  }[];
  return rows.map((row) => ({ ...row, changes: JSON.parse(row.changes) as Change[] }));
}

// A negative tally mutes just this direction on this column. Three is the
// proposal itself, so no second copy can survive dismissal or a direct edit.
function recommendations(
  { db }: StoreContext,
  pending: boolean,
  scope?: string,
  after = "",
  id?: string,
) {
  const rows = db
    .prepare(`SELECT r.id, r.scope, p.profile_id AS profileId, p.destination_revision AS destinationRevision,
  r.schema_name AS "schema", r.table_name AS "table", r.column_name AS "column", r.property,
  r.tally AS count, s.revision FROM recommendations r JOIN profiles p USING(scope)
  LEFT JOIN permissions s USING(scope)
  WHERE r.tally ${pending ? "=" : "<>"} 3 AND r.id>? AND (? IS NULL OR r.scope=?) AND (? IS NULL OR r.id=?)
  ORDER BY r.id LIMIT 128`)
    .all(after, scope ?? null, scope ?? null, id ?? null, id ?? null) as (Column & {
    property: Change["property"];
    count: number;
    id: string;
    scope: string;
    profileId: string;
    destinationRevision: string;
    revision: string | null;
  })[];
  return rows.map(({ schema, table, column, property, ...row }) => ({
    ...row,
    change: { schema, table, column, property, value: property === "always_ask" },
  }));
}

export function learn(
  ctx: StoreContext,
  destination: Destination,
  requestId: string,
  decision: "approve" | "reject",
  observed: z.infer<typeof observation>,
) {
  const scope = profileScope(destination);
  const current = rules(ctx, scope);
  if (observed.revision !== current.revision) return;
  const { db } = ctx;
  // A withdrawn reservation can return to review with the same request ID.
  if (
    !db
      .prepare(`UPDATE requests SET policy_json=json_set(coalesce(policy_json,'{}'),'$.memory',?)
   WHERE id=? AND released=1 AND profile_id=? AND destination_revision=?
   AND json_extract(policy_json,'$.memory') IS NULL`)
      .run(decision, requestId, destination.profileId, destination.destinationRevision).changes
  )
    return;
  const read = permissions(current.marks);
  const add =
    db.prepare(`INSERT INTO recommendations(id,scope,schema_name,table_name,column_name,property,tally)
 VALUES(?,?,?,?,?,?,1) ON CONFLICT(scope,schema_name,table_name,column_name,property)
 DO UPDATE SET tally=tally+1,id=excluded.id WHERE tally BETWEEN 1 AND 2`);
  const seen = new Set<string>();
  for (const column of observed.columns) {
    const { schema, table, column: name } = column;
    const target = JSON.stringify([schema, table, name]);
    if (seen.has(target) || read(column, "always_ask")) continue;
    seen.add(target);
    const marks = properties.filter((p) => read(column, p));
    if (decision === "approve") {
      for (const mark of marks) add.run(randomUUID(), scope, schema, table, name, mark);
    } else if (!marks.length) add.run(randomUUID(), scope, schema, table, name, "always_ask");
  }
}

function dismiss(
  { db }: StoreContext,
  scope: string,
  id: string,
  kind: "forget" | "resume" | "undo",
) {
  const from = kind === "undo" ? "dismissed" : "recommendations";
  const into = kind === "undo" ? "recommendations" : "dismissed";
  const valid = kind === "forget" ? "tally BETWEEN 1 AND 2" : kind === "resume" ? "tally=-1" : "1";
  const copied = db
    .prepare(
      `INSERT OR IGNORE INTO ${into} SELECT * FROM ${from} WHERE scope=? AND id=? AND ${valid}`,
    )
    .run(scope, id);
  if (!copied.changes) return null;
  db.prepare(`DELETE FROM ${from} WHERE scope=? AND id=?`).run(scope, id);
  return {};
}

export function editPermissions(
  ctx: StoreContext,
  input: z.infer<typeof permissionCommand>["input"],
) {
  const { db } = ctx;
  if (input.kind === "pending") {
    const agents = input.after
      ? []
      : pending(ctx).map(({ scope, ...row }) => ({ ...row, revision: rules(ctx, scope).revision }));
    const items = recommendations(ctx, true, undefined, input.after).map(
      ({ change, count, scope, ...row }) => ({ ...row, remember: true, changes: [change] }),
    );
    return [...items, ...agents];
  }
  const scope = profileScope(input);
  if (!db.prepare("SELECT 1 FROM profiles WHERE scope=?").get(scope)) return null;
  if (input.kind === "memory")
    return recommendations(ctx, false, scope, input.after).map(
      ({ id, change, count }): Recommendation => ({ id, change, count }),
    );
  if (input.kind === "forget" || input.kind === "resume" || input.kind === "undo")
    return dismiss(ctx, scope, input.id, input.kind);
  const current = rules(ctx, scope);
  // The tables list only needs to know whether the history can be opened.
  const settings = (row: Rules) => ({
    ...row,
    hasMemory: !!db
      .prepare("SELECT 1 FROM recommendations WHERE scope=? AND tally<>3 LIMIT 1")
      .get(scope),
  });
  if (input.kind === "get") return settings(current);
  const batch = pending(ctx, scope);
  const proposal = "id" in input ? batch.find((p) => p.id === input.id) : undefined;
  const memory =
    "id" in input && !proposal ? recommendations(ctx, true, scope, "", input.id)[0] : undefined;
  if ("id" in input && !proposal && !memory) return null;
  const discard = db.prepare("DELETE FROM permission_proposals WHERE id=?");
  if (input.kind === "reject") {
    if (memory)
      db.prepare(
        input.mute
          ? "UPDATE recommendations SET tally=-1 WHERE id=?"
          : "DELETE FROM recommendations WHERE id=?",
      ).run(input.id);
    else if (input.mute) return null;
    else discard.run(input.id);
    return {};
  }
  if (!("revision" in input) || input.revision !== current.revision) return null;
  const changes =
    input.kind === "accept" ? (memory ? [memory.change] : proposal!.changes) : input.changes;
  if (memory) {
    const read = permissions(current.marks);
    const change = memory.change;
    if (
      read(change, change.property) === change.value ||
      read(change, "always_ask") ||
      (change.value && properties.some((p) => read(change, p)))
    )
      return null;
  }
  const marks = new Map(current.marks.map((m) => [key(m, m.property), m]));
  for (const change of changes) marks.set(key(change, change.property), change);
  // A column shown as "Same as table" must follow future table edits too.
  const overrides = [...marks.values()].filter((m) =>
    m.column === undefined
      ? m.value
      : m.value !== (marks.get(key({ ...m, column: undefined }, m.property))?.value ?? false),
  );
  const next = { revision: randomUUID(), marks: overrides };
  const json = JSON.stringify(next.marks);
  if (Buffer.byteLength(json) > 256 * 1024) return null;
  if (input.kind === "correct") {
    const [c] = changes;
    if (
      changes.length !== 1 ||
      !c.column ||
      c.property === "always_ask" ||
      !differences(current, changes).length
    )
      return null;
    if (
      !db
        .prepare(`UPDATE requests SET policy_json=json_set(coalesce(policy_json,'{}'),'$.memory','corrected')
     WHERE id=? AND released=1 AND profile_id=? AND destination_revision=? AND lease_id=?
     AND state='leased' AND lease_expires_at>? AND expires_at>?
     AND EXISTS(SELECT 1 FROM current_targets WHERE request_id=requests.id AND allowed)`)
        .run(
          input.requestId,
          input.profileId,
          input.destinationRevision,
          input.leaseId,
          ctx.now(),
          ctx.now(),
        ).changes
    )
      return null;
  }
  for (const table of ["recommendations", "dismissed"]) {
    const clear = db.prepare(
      `DELETE FROM ${table} WHERE scope=? AND schema_name=? AND table_name=? AND (? IS NULL OR column_name=?) AND tally>0 AND (? IS NULL OR property=?)`,
    );
    for (const c of changes)
      clear.run(
        scope,
        c.schema,
        c.table,
        c.column ?? null,
        c.column ?? null,
        memory?.change.property ?? null,
        memory?.change.property ?? null,
      );
  }
  db.prepare(
    "INSERT INTO permissions(scope,revision,marks) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,marks=excluded.marks",
  ).run(scope, next.revision, json);
  // Never let an old proposal reinstate a setting the person already settled.
  for (const row of batch) {
    const remaining = differences(next, row.changes);
    if (!remaining.length) discard.run(row.id);
    else if (remaining.length !== row.changes.length)
      db.prepare("UPDATE permission_proposals SET changes=? WHERE id=?").run(
        JSON.stringify(remaining),
        row.id,
      );
  }
  return settings(next);
}
