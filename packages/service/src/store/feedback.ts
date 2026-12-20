import { z } from "zod";
import { z as schema } from "zod/v4";
import { descriptionLimit, feedbackKinds, titleLimit } from "../../../shared/src/feedback.js";
import { HIDDEN } from "../../../sql/src/sanitize.js";
import { digest, queueTransaction, type StoreContext } from "./db.js";
import type { SessionMeta } from "./types.js";

const proposal = schema.strictObject({
  kind: schema.enum(feedbackKinds),
  title: schema.string().min(1).max(titleLimit),
  description: schema.string().min(1).max(descriptionLimit),
});

// Publish the strict contract, but validate inside the handler so the SDK never echoes
// invalid fields or values in its diagnostics.
export const feedbackSchema = schema.looseObject({}).meta(schema.toJSONSchema(proposal));

function editable(value: string) {
  return !!value.trim() && !value.includes("\0") && value.isWellFormed();
}

function plain(value: string, field: "title" | "description") {
  if (value !== value.trim() || !value.isWellFormed() || value.search(HIDDEN) >= 0) return false;
  if (field === "title") return !/[\r\n\t]| {2}/.test(value);
  return !/\n[ \t]*\n[ \t]*\n/.test(value.replace(/\r\n?/g, "\n"));
}

export function proposeFeedback(
  ctx: StoreContext,
  registration: string,
  session: SessionMeta | null,
  raw: unknown,
) {
  const parsed = proposal.safeParse(raw);
  if (!parsed.success) return { status: "invalid" };
  const { kind, title, description } = parsed.data;
  if (!plain(title, "title") || !plain(description, "description")) return { status: "invalid" };
  const fingerprint = digest(JSON.stringify([kind, title, description]));
  return queueTransaction(ctx, () => {
    const now = ctx.now();
    const recent = ctx.db
      .prepare(`SELECT fingerprint FROM feedback_receipts
      WHERE registration_id = ? AND created_at > ?`)
      .pluck()
      .all(registration, now - 86_400_000);
    // A replay must reveal nothing about the person's edits, discard or handoff.
    if (recent.includes(fingerprint)) return { status: "pending_review" };
    if (recent.length >= 3) return { status: "rate_limited" };
    ctx.db
      .prepare("INSERT INTO feedback_receipts VALUES (?, ?, ?)")
      .run(registration, fingerprint, now);
    ctx.db
      .prepare(`INSERT INTO feedback_drafts (agent, harness, kind, title, description)
        VALUES (?, ?, ?, ?, ?)`)
      .run(session?.project ?? "", session?.harness ?? null, kind, title, description);
    return { status: "pending_review" };
  });
}

const id = z.number().int().safe().positive();
export const feedbackCommand = z
  .object({
    command: z.literal("feedback"),
    input: z.discriminatedUnion("action", [
      z.object({ action: z.literal("list"), after: id.optional() }).strict(),
      z.object({ action: z.literal("get"), id }).strict(),
      z.object({ action: z.literal("discard"), id }).strict(),
      z
        .object({
          action: z.literal("save"),
          id,
          kind: z.enum(feedbackKinds),
          title: z
            .string()
            .max(titleLimit)
            .refine(editable)
            .refine((s) => !/[\r\n]/.test(s)),
          description: z.string().max(descriptionLimit).refine(editable),
          includeVersions: z.boolean(),
        })
        .strict(),
    ]),
  })
  .strict();

export function feedback(ctx: StoreContext, input: z.infer<typeof feedbackCommand>["input"]) {
  switch (input.action) {
    case "list": {
      // The private channel has a 1 MiB frame limit. Fetch descriptions only on selection.
      const rows = ctx.db
        .prepare(`SELECT id, agent, harness, kind, title FROM feedback_drafts
        WHERE id > ? ORDER BY id LIMIT 101`)
        .all(input.after ?? 0);
      return { page: rows.slice(0, 100), more: rows.length > 100 };
    }
    case "get": {
      const draft = ctx.db
        .prepare(`SELECT id, agent, harness, kind, title, description,
        include_versions AS includeVersions FROM feedback_drafts WHERE id = ?`)
        .get(input.id) as { includeVersions: number } | undefined;
      return draft ? { ...draft, includeVersions: !!draft.includeVersions } : null;
    }
    case "discard":
      ctx.db.prepare("DELETE FROM feedback_drafts WHERE id = ?").run(input.id);
      return {};
    case "save":
      return ctx.db
        .prepare(`UPDATE feedback_drafts SET kind = ?, title = ?, description = ?,
        include_versions = ? WHERE id = ?`)
        .run(input.kind, input.title, input.description, Number(input.includeVersions), input.id)
        .changes
        ? {}
        : null;
  }
}
