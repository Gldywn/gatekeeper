import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AccessMode, ReviewFindings } from "@gatekeeper/shared";
import { z } from "zod";
import { agentMessage, planLoad } from "../../sql/src/load.js";
import { rank } from "../../sql/src/risk.js";
import { LEASE_MS } from "./config.js";
import { concerns, policy as modelPolicy } from "./decision.js";
import { dataProperties } from "./marks.js";
import { type ModelReviews, modelName } from "./models.js";
import { learn, observation, rules } from "./permissions.js";
import { postgresRoutines, postgresVerdict } from "./postgres-input.js";
import { currentMode, reject } from "./queue.js";
import type { StoreContext } from "./store/db.js";
import { markExecuting, requireLease, resolve, withdrawExecution } from "./store/requests.js";

const lease = z
  .object({
    requestId: z.string(),
    leaseId: z.string(),
    attemptId: z.string().nullable(),
  })
  .strict();
const binding = lease.omit({ attemptId: true }).extend({
  sql: z.string().max(100_000),
  profileId: z.string(),
  destinationRevision: z.string(),
  registrationId: z.string().uuid(),
  generation: z.string().uuid(),
  source: z.literal("human"),
});
const attempt = binding.extend({
  source: z.enum(["human", "automatic"]),
  attemptId: z.string(),
  verdict: z.enum(["read", "write", "destructive", "unknown"]),
  access: z.enum(["read", "write", "destructive"]),
  modeGeneration: z.string().uuid().optional(),
});
const humanDecision = binding.extend({
  heavy: z.boolean().optional(),
  observation: observation.optional(),
  marks: z.array(z.enum(dataProperties)).max(2).optional(),
  check: z
    .object({
      model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      concerns: z
        .array(z.enum(concerns as [string, ...string[]]))
        .max(concerns.length)
        .nullable(),
      reason: z.literal("size").optional(),
    })
    .strict()
    .optional(),
});

// The card can outlive the service's in-memory check after a hold. Freeze its answer,
// never a later result or a fresh comparison against today's cutoffs.
function findings({
  marks = [],
  check,
}: Pick<z.infer<typeof humanDecision>, "marks" | "check">): ReviewFindings | undefined {
  if (!marks.length && !check) return;
  return {
    marks,
    ...(check && { check: { ...check, name: modelName(check.model), policy: modelPolicy } }),
  };
}
export const result = z
  .object({
    status: z.literal("approved"),
    rows: z.array(z.array(z.string().nullable())).max(10000),
    fields: z
      .array(z.object({ name: z.string(), typeOid: z.number().int().nonnegative() }).strict())
      .max(1664),
    truncated: z.boolean(),
    rowCount: z.number().int().nonnegative().nullable(),
    affectedRows: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export const maintain = z
  .object({
    command: z.literal("maintain"),
    leases: z.array(lease).max(256),
  })
  .strict();
export const review = z
  .object({
    command: z.literal("review"),
    action: z.discriminatedUnion("kind", [
      humanDecision.extend({
        kind: z.literal("approve"),
        // The second click on a statement the classifier could not read.
        confirmed: z.literal(true).optional(),
        withoutAutoStop: z.literal(true).optional(),
        // The mode the person approved a change, or confirmed an unknown statement, in.
        modeGeneration: z.string().uuid().optional(),
      }),
      binding.extend({
        kind: z.literal("evaluate"),
        // The names the driver proved to be excluded columns, under the settings it had.
        exempt: z
          .object({
            revision: z.string().uuid().nullable(),
            places: z
              .array(
                z
                  .object({
                    at: z.number().int().positive(),
                    property: z.enum(dataProperties),
                  })
                  .strict(),
              )
              .max(512),
          })
          .strict()
          .optional(),
      }),
      // A saved mark holds this read, so no model is asked about it.
      binding.extend({ kind: z.literal("hold"), revision: z.string().uuid() }),
      binding.extend({ kind: z.literal("takeOver") }),
      binding.extend({
        kind: z.literal("auto"),
        source: z.literal("automatic"),
      }),
      humanDecision.extend({
        kind: z.literal("reject"),
        reason: z.string().max(2000).optional(),
      }),
      attempt.extend({ kind: z.literal("dispatch") }),
      attempt.extend({ kind: z.literal("withdraw"), permissionHold: z.boolean().optional() }),
      attempt.extend({
        kind: z.literal("resolve"),
        archive: z
          .string()
          .max(12 * 1024 * 1024)
          .optional(),
        outcome: z.union([
          result,
          result
            .omit({ rows: true, fields: true })
            .extend({ sentCount: z.number().int().min(0).max(10000) }),
          z.object({ status: z.literal("failed") }).strict(),
          z
            .object({
              status: z.literal("failed"),
              error: z.string().max(200),
              databaseMessage: z
                .string()
                .max(16 * 1024)
                .optional(),
              sqlstate: z
                .string()
                .regex(/^[A-Z0-9]{5}$/)
                .optional(),
            })
            .strict(),
        ]),
      }),
    ]),
  })
  .strict();

// Setup may finish after proposal expiry. Keep authority to settle the attempt,
// never to dispatch it past the original deadline.
export function maintainLeases(
  ctx: StoreContext,
  reviewer: (id: string) => string,
  leases: z.infer<typeof maintain>["leases"],
  now: number,
) {
  const renew = ctx.db.prepare(`UPDATE requests SET lease_expires_at =
    MAX(lease_expires_at, CASE WHEN state='executing'
    THEN @until ELSE MIN(expires_at,@until) END)
    WHERE id=@requestId AND lease_holder=@child AND lease_id=@leaseId AND lease_expires_at>@now
    AND attempt_id IS @attemptId AND state IN ('leased','executing')
    RETURNING lease_expires_at AS deadline`);
  return leases.map(
    (entry) =>
      (
        renew.get({ ...entry, child: reviewer(entry.requestId), now, until: now + LEASE_MS }) as
          | { deadline: number }
          | undefined
      )?.deadline ?? null,
  );
}

// The settings that held this read for a person, and the lease they held it under.
function recordHold(ctx: StoreContext, id: string, leaseId: string, revision: string | null) {
  ctx.db
    .prepare(`UPDATE requests SET policy_json=json_set(coalesce(policy_json,'{}'),
      '$.permissionHold',?,'$.heldRevision',?) WHERE id=?`)
    .run(leaseId, revision, id);
}

export function decideReview(
  ctx: StoreContext,
  child: string,
  action: z.infer<typeof review>["action"],
  models: ModelReviews,
) {
  const {
    requestId: id,
    leaseId,
    sql,
    registrationId,
    generation,
    profileId,
    destinationRevision,
    source,
  } = action;
  const row = requireLease(ctx, id, leaseId);
  const fingerprint = (
    attemptId: string,
    verdict: string,
    access: string,
    modeGeneration?: string,
  ) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          child,
          id,
          leaseId,
          attemptId,
          registrationId,
          generation,
          profileId,
          destinationRevision,
          sql,
          source,
          verdict,
          access,
          ...(modeGeneration ? [modeGeneration] : []),
        ]),
      )
      .digest("hex");
  const handedOff = (row.policy as { handedOff?: boolean } | null)?.handedOff === true;
  const live = ctx.db
    .prepare(`SELECT channel FROM current_targets WHERE request_id=? AND allowed`)
    .pluck()
    .get(id);
  if (
    row.leaseHolder !== child ||
    row.sql !== sql ||
    !row.released ||
    row.profileId !== profileId ||
    row.destinationRevision !== destinationRevision ||
    !ctx.db
      .prepare(
        `SELECT 1 FROM request_targets WHERE request_id=? AND registration_id=? AND generation=? AND profile_id=? AND destination_revision=?`,
      )
      .get(id, registrationId, generation, profileId, destinationRevision) ||
    !row.leaseExpiresAt ||
    row.leaseExpiresAt <= ctx.now()
  )
    throw Error();
  const policy = row.policy as {
    memory?: string;
    sensitivity?: ReviewFindings;
    permissionHold?: string;
    heldRevision?: string | null;
    approval?: { source: string; decision?: { permissionRevision: string | null } };
  } | null;
  const automatic = () => {
    if (policy?.memory === "corrected") throw Error();
    const decision = models.automatic(leaseId, row.sql);
    if (
      !ctx.db
        .prepare(`SELECT 1 FROM auto_modes WHERE profile_id=? AND destination_revision=?
          AND activation=? AND revision=?`)
        .get(profileId, destinationRevision, decision.activation, decision.revision)
    )
      throw Error();
    const permissionRevision = rules(ctx, action).revision;
    // An edit since the check can bring back a question nobody asked.
    if (decision.exempt && decision.exempt.revision !== permissionRevision) throw Error();
    return { ...decision, permissionRevision };
  };
  if (
    action.kind === "approve" ||
    action.kind === "reject" ||
    action.kind === "auto" ||
    action.kind === "takeOver" ||
    action.kind === "evaluate" ||
    action.kind === "hold"
  ) {
    if (!live || row.state !== "leased" || row.expiresAt <= ctx.now()) throw Error();
    // Classified again here, never taken from the card: only a read can be evaluated,
    // run automatically or teach Remember mode.
    const verdict = postgresVerdict(row.sql);
    const read = verdict === "read";
    if (action.kind === "reject") {
      // Only a displayed warning warrants hints. Never include catalog facts.
      const hints = action.heavy ? planLoad(row.sql, "postgresql").hints : [];
      resolve(
        ctx,
        id,
        leaseId,
        {
          status: "rejected",
          reason: agentMessage(action.reason, hints),
          typedReason: action.reason?.trim() || undefined,
          gatekeeperWarnings: hints.length ? hints : undefined,
          declinedBy: action.source,
        },
        action.heavy,
        findings(action),
      );
      if (read && action.observation && action.reason === undefined)
        learn(ctx, action, id, "reject", action.observation);
      return {};
    }
    // The claim recorded the verdict the card shows. A different one is a stale decision.
    if (ctx.db.prepare("SELECT verdict FROM requests WHERE id=?").pluck().get(id) !== verdict)
      throw Error();
    if (action.kind === "takeOver") {
      if (!read) throw Error();
      models.disarm(profileId, leaseId);
      return {};
    }
    if (action.kind === "evaluate") {
      if (!read) throw Error();
      if (action.exempt && action.exempt.revision !== rules(ctx, action).revision) throw Error();
      return models.inspect(leaseId, action.exempt);
    }
    if (action.kind === "hold") {
      if (!read || action.revision !== rules(ctx, action).revision) throw Error();
      // Remember mode learns only from a read Auto mode covers. What a model would say is unknown.
      const held = policy?.memory !== "corrected" && models.covers(leaseId);
      if (held) recordHold(ctx, id, leaseId, action.revision);
      return { held };
    }
    const armed = currentMode(ctx, action);
    const mode = armed?.mode ?? "read";
    // A read runs read-only in every mode. A change needs the person's own approval in a mode
    // that covers it, and an unknown statement runs in the mode it was confirmed in. Either way
    // the approval names the current generation, Read's included, and the binding keeps it.
    const human =
      action.kind === "approve" && !!armed && action.modeGeneration === armed.generation;
    let access: AccessMode;
    if (read) access = "read";
    else if (verdict === "unknown" && human && action.confirmed) access = mode;
    else if (
      (verdict === "write" || verdict === "destructive") &&
      human &&
      rank(mode) >= rank(verdict)
    )
      access = verdict;
    else throw Error();
    const modeGeneration = read ? undefined : armed?.generation;
    // The confirmation of an unknown statement is part of the decision the person made.
    const approval =
      action.kind === "auto"
        ? { source, decision: automatic() }
        : {
            source,
            ...(verdict === "unknown" && { confirmed: true as const }),
            ...(action.withoutAutoStop && { withoutAutoStop: true as const }),
          };
    const bound = {
      requestId: id,
      leaseId,
      sql,
      registrationId,
      generation,
      profileId,
      destinationRevision,
      source,
    };
    const { attemptId } = markExecuting(
      ctx,
      id,
      leaseId,
      approval,
      action.kind === "approve"
        ? findings(action)
        : findings({ check: { model: approval.decision!.model, concerns: [] } }),
      action.kind === "approve" && action.heavy,
    );
    if (
      action.kind === "approve" &&
      read &&
      action.observation &&
      policy?.permissionHold === leaseId &&
      policy.heldRevision === action.observation.heldRevision
    )
      learn(ctx, action, id, "approve", action.observation);
    ctx.db
      .prepare(`UPDATE requests SET policy_json=json_set(policy_json,'$.reservation',?),
        lease_expires_at=max(lease_expires_at,?), access=?, armed_mode=? WHERE id=?`)
      .run(
        fingerprint(attemptId, verdict, access, modeGeneration),
        ctx.now() + LEASE_MS,
        access,
        mode,
        id,
      );
    return {
      bound: { ...bound, attemptId, verdict, access, ...(modeGeneration && { modeGeneration }) },
      routineCheck: action.kind === "auto" ? postgresRoutines(row.sql) : undefined,
      marks: action.kind === "auto" ? rules(ctx, action).marks : undefined,
      exempt: action.kind === "auto" ? approval.decision?.exempt?.places : undefined,
      deadline: Math.min(row.leaseExpiresAt, row.expiresAt),
    };
  }
  if (
    row.state !== "executing" ||
    row.attemptId !== action.attemptId ||
    (row.policy as { reservation?: string })?.reservation !==
      fingerprint(action.attemptId, action.verdict, action.access, action.modeGeneration) ||
    (row.policy as { approval?: { source: string } })?.approval?.source !== source
  )
    throw Error();
  if (action.kind === "dispatch") {
    if (!live || handedOff || row.expiresAt <= ctx.now()) throw Error();
    // Any mode change, reset or protection change since the decision keeps it unsent.
    // Only an ordinary read, bound without a generation, is independent of the mode.
    if (
      action.verdict !== "read" &&
      (!action.modeGeneration || currentMode(ctx, action)?.generation !== action.modeGeneration)
    )
      throw Error();
    if (
      source === "automatic" &&
      !isDeepStrictEqual(
        (row.policy as { approval?: { decision?: unknown } }).approval?.decision,
        automatic(),
      )
    )
      throw Error();
    const withheld =
      live === "relay"
        ? undefined
        : !ctx.db
            .prepare(`SELECT 1 FROM sessions s
      JOIN conversations c ON c.id=s.conversation_id AND c.agent=s.harness
      WHERE s.session_id=? AND c.profile_id=? AND c.destination_revision=? AND c.share_results=1`)
            .get(row.sessionId, profileId, destinationRevision);
    ctx.db
      .prepare(`UPDATE requests SET policy_json=json_set(policy_json,'$.handedOff',json('true')),
      withheld=? WHERE id=?`)
      .run(withheld === undefined ? null : Number(withheld), id);
    return {
      attemptId: action.attemptId,
      deadline: Math.min(row.leaseExpiresAt, row.expiresAt),
      withheld,
    };
  }
  if (action.kind === "withdraw") {
    if (handedOff) throw Error();
    // Without authority the request is refused below, as its agent already reads it.
    withdrawExecution(ctx, id, leaseId, !!live);
    if (source === "automatic" && action.permissionHold)
      recordHold(ctx, id, leaseId, policy?.approval?.decision?.permissionRevision ?? null);
    models.drop(leaseId);
    // Its access is already gone, so no sweep runs first: a lapsed lease must not turn this
    // refusal into an expiry.
    if (!live) reject(ctx, id, "leased", "withdraw");
    return {};
  }
  const { outcome } = action;
  const archive = action.archive === undefined ? undefined : Buffer.from(action.archive, "base64");
  if (
    archive &&
    ((!handedOff && (outcome.status !== "failed" || action.access === "read")) ||
      archive.length < 28 ||
      archive.length > 9 * 1024 * 1024 ||
      archive.toString("base64") !== action.archive)
  )
    throw Error();
  const hidden = row.withheld !== undefined && (row.withheld || !archive);
  if (outcome.status === "approved") {
    const sent = "sentCount" in outcome ? outcome.sentCount : outcome.rows.length;
    if (
      !handedOff ||
      hidden !== "sentCount" in outcome ||
      Buffer.byteLength(JSON.stringify(outcome)) > 8 * 1024 * 1024 ||
      // A read is rolled back: it changed nothing it could count.
      (outcome.affectedRows !== undefined && action.access === "read") ||
      ("rows" in outcome && outcome.rows.some((r) => r.length !== outcome.fields.length)) ||
      (outcome.truncated
        ? outcome.rowCount !== null && outcome.rowCount <= sent
        : outcome.rowCount !== sent)
    )
      throw Error();
    resolve(ctx, id, leaseId, { rows: [], fields: [], ...outcome, archive });
    // The short-lived result is swept independently of history and may have
    // been cut before the very first row. Keep this fact even if sealing failed.
    ctx.db
      .prepare(`UPDATE requests SET policy_json=json_set(policy_json,
      '$.sentCount', ?, '$.truncated', json(?)) WHERE id=?`)
      .run(sent, JSON.stringify(outcome.truncated), id);
  } else {
    if (!("error" in outcome)) {
      if (!hidden) throw Error();
      resolve(ctx, id, leaseId, { status: "failed", error: null, archive });
      return {};
    }
    if (
      (hidden && outcome.sqlstate) ||
      (outcome.databaseMessage !== undefined &&
        (row.withheld !== false ||
          !archive ||
          !outcome.sqlstate ||
          outcome.error === "execution_unknown"))
    )
      throw Error();
    // A terminal failure still has a decision, even if the connection failed before dispatch.
    if (!handedOff) withdrawExecution(ctx, id, leaseId);
    resolve(ctx, id, leaseId, { ...outcome, archive }, false, policy?.sensitivity);
    if (outcome.sqlstate && handedOff && outcome.error !== "execution_unknown")
      ctx.db
        .prepare("UPDATE requests SET policy_json=json_set(policy_json,'$.sqlstate',?) WHERE id=?")
        .run(outcome.sqlstate, id);
  }
  return {};
}
