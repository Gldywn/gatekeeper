import { createHash, randomUUID } from "node:crypto";
import { toUSVString } from "node:util";
import { z } from "zod";
import { queueTransaction, type StoreContext } from "../src/store/db.js";
import { type Change, key, permissions, properties, type Rules } from "./marks.js";
import { profileScope } from "./queue.js";

const identifier = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => toUSVString(s) === s && !s.includes("\0"));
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
      z.object({ kind: z.literal("pending") }).strict(),
      z.object({ kind: z.literal("get"), ...destination }).strict(),
      z.object({ kind: z.literal("save"), ...destination, revision, changes }).strict(),
      z.object({ kind: z.literal("accept"), ...destination, revision, id }).strict(),
      z.object({ kind: z.literal("reject"), ...destination, id }).strict(),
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

export function editPermissions(
  ctx: StoreContext,
  input: z.infer<typeof permissionCommand>["input"],
) {
  const { db } = ctx;
  if (input.kind === "pending")
    return pending(ctx).map(({ scope, ...row }) => ({
      ...row,
      revision: rules(ctx, scope).revision,
    }));
  const scope = profileScope(input);
  if (!db.prepare("SELECT 1 FROM profiles WHERE scope=?").get(scope)) return null;
  const current = rules(ctx, scope);
  if (input.kind === "get") return current;
  const batch = pending(ctx, scope);
  const proposal = "id" in input ? batch.find((p) => p.id === input.id) : undefined;
  if ("id" in input && !proposal) return null;
  const discard = db.prepare("DELETE FROM permission_proposals WHERE id=?");
  if (input.kind === "reject") {
    discard.run(input.id);
    return {};
  }
  if (input.revision !== current.revision) return null;
  const changes = input.kind === "accept" ? proposal!.changes : input.changes;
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
  return next;
}
