import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { toUSVString } from "node:util";
import { z } from "zod";
import type { AccessRegistry } from "./access.js";
import { type Ask, askCommand } from "./ask/ask.js";
import { auditExport, auditInput } from "./audit-export.js";
import { LEASE_MS } from "./config.js";
import { collect, collected, complete } from "./metadata.js";
import { ModelReviews, modelCommand } from "./models.js";
import { editPermissions, permissionCommand, rules } from "./permissions.js";
import { lines } from "./private.js";
import { MAX_INPUT } from "./protocol.js";
import {
  armMode,
  attention,
  claim,
  currentMode,
  decide,
  drain,
  forgetPreparation,
  grantAsk,
  interruptOpenings,
  lastCovered,
  listGrants,
  opening,
  setProfiles,
  switchDatabase,
} from "./queue.js";
import { decideReview, maintain, maintainLeases, review } from "./review.js";
import type { ServiceSessions } from "./sessions.js";
import { historyItem, listActivity, readArchive } from "./store/audit.js";
import { announce, digest, queueTransaction, type StoreContext } from "./store/db.js";
import { feedback, feedbackCommand } from "./store/feedback.js";
import { settleQueue } from "./store/requests.js";

const registrationId = z.string().uuid().toLowerCase();
const id = z.string().uuid();
const owner = z.object({ installationId: id, launchNonce: id, childGeneration: id }).strict();
export type Launch = z.infer<typeof owner>;
const valueOfLength = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !!s.trim() && !s.includes("\0") && toUSVString(s) === s);
const value = valueOfLength(200);
const destination = { profileId: value, destinationRevision: value };
const agent = z.object({ harness: value, project: value }).strict();
const profiles = z.array(
  z
    .object({
      ...destination,
      name: value,
      activation: id.optional(),
      revisions: z.array(value).optional(),
      tag: valueOfLength(32).nullish(),
      schemaAccess: z.boolean().optional(),
      readOnly: z.boolean().optional(),
    })
    .strict(),
);
const command = z.discriminatedUnion("command", [
  z
    .object({
      command: z.literal("attach"),
      profiles,
      agents: z.record(registrationId, agent).default({}),
    })
    .strict(),
  z.object({ command: z.literal("usage"), day: z.number().int().nonnegative() }).strict(),
  modelCommand,
  permissionCommand,
  z
    .object({
      command: z.literal("autoMode"),
      ...destination,
      activation: id.nullable(),
      revision: id,
    })
    .strict(),
  z
    .object({
      command: z.literal("mode"),
      expected: id.optional(),
      ...destination,
      mode: z.enum(["read", "write", "destructive"]),
    })
    .strict(),
  z.object({ command: z.literal("attention"), ready: z.array(id).default([]) }).strict(),
  z
    .object({
      command: z.literal("drain"),
      preparing: valueOfLength(256).optional(),
      keepPending: z.literal(true).optional(),
    })
    .strict(),
  z.object({ command: z.literal("setProfiles"), profiles }).strict(),
  z.object({ command: z.literal("renewPreparation"), ...destination }).strict(),
  z
    .object({ command: z.literal("switchDatabase"), expected: id, profile: profiles.element })
    .strict(),
  z
    .object({
      command: z.literal("grants"),
      after: id.optional(),
      retained: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("decide"),
      generation: id,
      decision: z.enum(["allow", "decline", "withdraw", "ensureWithdrawn"]),
    })
    .strict(),
  z
    .object({
      command: z.literal("claim"),
      ...destination,
      opened: z.boolean().optional(),
      model: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("opening"),
      ...destination,
      after: z.string().optional(),
      end: z.enum(["failed", "cancelled"]).optional(),
    })
    .strict(),
  z.object({ command: z.literal("collect"), checking: z.array(value).optional() }).strict(),
  collected,
  maintain,
  review,
  z.object({ command: z.literal("audit"), ...destination, input: auditInput }).strict(),
  z
    .object({
      command: z.literal("archive"),
      ...destination,
      requestId: value,
      conversationId: id.optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("history"),
      ...destination,
      labelsFor: z.array(value).max(256).optional(),
      before: z.object({ decidedAt: z.number().int(), id: z.string() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("register"),
      agent: agent.optional(),
    })
    .strict(),
  z.object({ command: z.literal("list") }).strict(),
  z.object({ command: z.literal("registerAsk"), agent }).strict(),
  z
    .object({
      command: z.literal("grantAsk"),
      registrationId,
      conversationId: id,
      share: z.boolean().optional(),
      ...destination,
    })
    .strict(),
  askCommand,
  z.object({ command: z.literal("roster") }).strict(),
  z.object({ command: z.literal("dismissSchema"), ...destination }).strict(),
  feedbackCommand,
  z.object({ command: z.literal("renew"), registrationId }).strict(),
  z.object({ command: z.literal("revoke"), registrationId }).strict(),
]);

export function nativeHost(ctx: StoreContext, control: Duplex, launch: Launch, parser: boolean) {
  const identity = owner.parse(launch);
  const agents = new Map<string, z.infer<typeof agent>>();
  // Only this control stream witnessed these handoffs. A fresh service cannot adopt them.
  const sent = new Map<string, { leaseId: string; attemptId: string; holder: string }>();
  const message = z.object({ input: command, owner, ownerLease: id.optional() }).strict();
  let ownerLease: string | undefined;
  let accepting = true;
  let deadline = 0;
  let monotonic = 0;
  let wakeUntil = 0;
  // The host and its cards must lapse together: a Mac can sleep between two readings of a clock.
  function renew(at: { wall: number; monotonic: number }) {
    wakeUntil = 0;
    deadline = at.wall + LEASE_MS;
    monotonic = at.monotonic + LEASE_MS;
    return deadline;
  }
  const clocks = () => ({ wall: ctx.now(), monotonic: performance.now() });
  function ready() {
    if (deadline && (ctx.now() >= deadline || performance.now() >= monotonic)) deadline = -1;
    return deadline > 0 && control.readable && control.writable;
  }
  // The timer can sweep before the first heartbeat on wake. Give this stream one
  // renewal interval to reattach, without ever reopening a terminal request.
  ctx.beforeLeaseSweep = (now) => {
    if (!sent.size || ready() || !control.readable || !control.writable) return;
    wakeUntil ||= now + LEASE_MS;
    if (now >= wakeUntil) return;
    const resume = ctx.db.prepare(`UPDATE requests SET lease_expires_at=max(lease_expires_at,@until)
      WHERE id=@id AND state='executing' AND lease_holder=@holder AND lease_id=@leaseId
      AND attempt_id=@attemptId AND json_extract(policy_json,'$.handedOff')=1
      AND EXISTS (SELECT 1 FROM current_targets WHERE request_id=@id AND allowed)`);
    for (const [id, binding] of sent) resume.run({ id, ...binding, until: wakeUntil });
  };
  function parse(line: string) {
    const packet = message.parse(JSON.parse(line));
    if (
      packet.ownerLease !== ownerLease ||
      packet.owner.installationId !== identity.installationId ||
      packet.owner.launchNonce !== identity.launchNonce ||
      packet.owner.childGeneration !== identity.childGeneration
    )
      throw new Error();
    return packet.input;
  }
  function attach(input: Extract<z.infer<typeof command>, { command: "attach" }>) {
    if (!accepting || !control.readable || !control.writable || ready()) return null;
    queueTransaction(ctx, () => {
      // Only a review lease proves the previous child did not send the SQL.
      ctx.db.exec("UPDATE requests SET lease_expires_at = 0 WHERE state = 'leased'");
      // A new owner, or the same one after its lease lapsed, starts every connection in Read.
      ctx.db.exec("DELETE FROM modes");
      settleQueue(ctx);
      setProfiles(ctx, identity.installationId, input.profiles);
      ctx.db.exec("DELETE FROM metadata");
      if (!ownerLease) interruptOpenings(ctx);
      // Older sessions only kept the MCP client name. Attribute them by access, never by session order.
      ctx.db
        .prepare(`UPDATE sessions SET harness=json_extract(a.value,'$.harness'),
        project=json_extract(a.value,'$.project')
        FROM requests r JOIN request_targets t ON t.request_id=r.id
        JOIN json_each(?) a ON a.key=t.registration_id
        WHERE sessions.project IS NULL AND sessions.session_id=r.session_id`)
        .run(JSON.stringify(input.agents));
    });
    agents.clear();
    for (const [id, name] of Object.entries(input.agents)) agents.set(id, name);
    // Even on the same stream a buffered command from before sleep must stay fenced.
    ownerLease = randomUUID();
    return { owner: identity, ownerLease, deadline: renew(clocks()) };
  }
  function update<T>(action: () => T) {
    return queueTransaction(ctx, () => {
      settleQueue(ctx);
      const result = action();
      if (!ready()) throw new Error();
      return result;
    });
  }
  const reviewer = (id?: string) =>
    (id && sent.get(id)?.holder) || digest(JSON.stringify([identity, ownerLease]));
  function stopAdmission(preparing?: string, keep = false) {
    accepting = false;
    try {
      const status = update(() => (preparing ? { running: preparing } : drain(ctx, keep)));
      if (!("drained" in status)) accepting = true;
      return status;
    } catch (error) {
      accepting = true;
      throw error;
    }
  }
  return {
    ctx,
    agents,
    identity,
    parse,
    ready: () => accepting && ready(),
    stopAdmission,
    attach,
    clocks,
    renew,
    update,
    parser,
    reviewer,
    sent,
  };
}

export async function serveAdmin(
  host: ReturnType<typeof nativeHost>,
  control: Duplex,
  sessions: ServiceSessions,
  accesses: AccessRegistry,
  ask: Ask,
) {
  // One notice of each kind stands for every change until the host asks again, so a stalled
  // host never finds a queue of them.
  const told = new Set<string>();
  const notice = (line: string) => () => {
    if (told.has(line) || !control.writable) return;
    told.add(line);
    control.write(line);
  };
  const ring = notice('{"changed":true}\n');
  host.ctx.ring = ring;
  ask.ring = notice('{"changed":"ask"}\n');
  const models = new ModelReviews(ring);
  const audit = auditExport(host.ctx);
  async function run(input: z.infer<typeof command>) {
    if (input.command === "attach") {
      models.clear();
      return host.attach(input);
    }
    if (!host.ready()) return null;
    const { ctx, identity } = host;
    const hasProfile = ctx.db.prepare(
      "SELECT 1 FROM profiles WHERE profile_id=? AND destination_revision=?",
    );
    switch (input.command) {
      case "permissions":
        return host.update(() => editPermissions(ctx, input.input));
      case "attention":
        return {
          ...host.update(() => attention(ctx, models, new Set(input.ready))),
          active: lastCovered(ctx, (id) => sessions.registrationFor(id)),
        };
      case "drain": {
        const status = host.stopAdmission(input.preparing, input.keepPending);
        if ("drained" in status) await sessions.disconnect();
        return status;
      }
      case "usage": {
        const start = input.day * 86_400_000;
        return ctx.db
          .prepare(`SELECT count(*) AS requests,
          count(*) FILTER (WHERE json_extract(policy_json, '$.approval.source') = 'automatic') AS automatic,
          count(*) FILTER (WHERE state = 'rejected' AND json_extract(policy_json, '$.declinedBy') = 'human') AS denied,
          EXISTS(SELECT 1 FROM requests) AS requested,
          EXISTS(SELECT 1 FROM requests WHERE json_extract(policy_json, '$.approval.source') = 'human'
            OR json_extract(policy_json, '$.declinedBy') = 'human') AS decided
          FROM requests WHERE created_at >= ? AND created_at < ?`)
          .get(start, start + 86_400_000);
      }
      case "model":
        if (input.input.kind === "clear") ctx.db.exec("DELETE FROM auto_modes");
        return models.settings(input.input);
      case "autoMode":
        return host.update(() => {
          const destination = [input.profileId, input.destinationRevision];
          if (!hasProfile.get(...destination)) return null;
          models.disarm(input.profileId);
          if (input.activation)
            ctx.db
              .prepare("INSERT OR REPLACE INTO auto_modes VALUES(?,?,?,?)")
              .run(...destination, input.activation, input.revision);
          else
            ctx.db
              .prepare("DELETE FROM auto_modes WHERE profile_id=? AND destination_revision=?")
              .run(...destination);
          return {};
        });
      case "mode":
        return host.update(() => {
          if (input.expected && currentMode(ctx, input)?.generation !== input.expected) return null;
          return armMode(ctx, input, input.mode);
        });
      case "dismissSchema":
        return host.update(() => {
          if (!hasProfile.get(input.profileId, input.destinationRevision)) return null;
          ctx.db
            .prepare("INSERT OR IGNORE INTO schema_hints VALUES (?,?)")
            .run(input.profileId, input.destinationRevision);
          return {};
        });
      case "renewPreparation":
        return host.update(() => {
          if (!currentMode(ctx, input)) return null;
          forgetPreparation(ctx, input.profileId);
          return {};
        });
      case "switchDatabase": {
        const result = host.update(() =>
          switchDatabase(ctx, identity.installationId, input.expected, input.profile),
        );
        if (result && !("busy" in result)) {
          models.clear(input.profile.profileId);
          ask.retire(input.profile.profileId);
        }
        return result;
      }
      case "setProfiles":
        return host.update(() => {
          setProfiles(ctx, identity.installationId, input.profiles);
          return {};
        });
      case "grants":
        return host.update(() => listGrants(ctx, input.after, input.retained));
      case "decide":
        return host.update(() =>
          input.decision === "ensureWithdrawn"
            ? (decide(ctx, input.generation, "withdraw") ?? {})
            : decide(ctx, input.generation, input.decision),
        );
      case "claim":
        return host.update(() => {
          const row = claim(ctx, host.reviewer(), input, host.parser ? models : undefined);
          if (!row) return null;
          const reply = { ...row, ...rules(ctx, input) };
          // SQL, intent, relations and marks fit the host frame even when
          // escaped. The derived plan can repeat identifiers from the SQL.
          if (Buffer.byteLength(JSON.stringify(reply)) > MAX_INPUT) {
            if (row.leaseId && row.planned) models.drop(row.leaseId);
            reply.permissionPlan = null;
            reply.automatic = undefined;
            reply.planned = undefined;
          }
          return reply;
        });
      case "opening": {
        const reply = host.update(() => opening(ctx, input, input.end));
        if (input.end === "cancelled") ask.retire(input.profileId);
        if (input.end) models.clear(input.profileId);
        return reply;
      }
      case "collect":
        return host.update(() => collect(ctx, input.checking));
      case "collected":
        return host.update(() => complete(ctx, input));
      case "audit":
        return audit(input, input.input);
      case "archive": {
        if (
          input.conversationId &&
          !ask.shareTarget({ ...input, conversationId: input.conversationId })
        )
          return null;
        if (
          !ctx.db
            .prepare(`SELECT 1 FROM profiles p JOIN requests r USING(profile_id,destination_revision)
          JOIN results k ON k.request_id=r.id
          WHERE p.profile_id=? AND p.destination_revision=? AND r.id=? AND length(k.payload)<=?`)
            .get(input.profileId, input.destinationRevision, input.requestId, 9 * 1024 * 1024)
        )
          return null;
        return readArchive(ctx, input.requestId, input)?.toString("base64") ?? null;
      }
      case "history": {
        if (!hasProfile.get(input.profileId, input.destinationRevision)) return null;
        if (input.labelsFor) {
          // Use one already visible request per session. Never reveal another profile's labels.
          return ctx.db
            .prepare(`SELECT r.session_id AS sessionId, s.session_label AS label
              FROM requests r JOIN sessions s USING(session_id)
              WHERE r.id IN (SELECT value FROM json_each(?)) AND r.profile_id=? AND r.destination_revision=?
              AND r.released=1 AND r.decided_at IS NOT NULL`)
            .all(JSON.stringify(input.labelsFor), input.profileId, input.destinationRevision);
        }
        const entries = listActivity(ctx, input, 21, input.before);
        let remaining = MAX_INPUT - 256;
        const page = [];
        for (const entry of entries.slice(0, 20)) {
          const item = historyItem(ctx, input, entry);
          remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
          if (remaining < 0) break;
          page.push(item);
        }
        return { page, more: entries.length > page.length, labelRevision: ctx.labelRevision };
      }
      case "maintain": {
        const at = host.clocks();
        const deadlines = host.update(() =>
          maintainLeases(ctx, host.reviewer, input.leases, at.wall),
        );
        input.leases.forEach(({ requestId, attemptId, leaseId }, i) => {
          const entry = host.sent.get(requestId);
          if (!deadlines[i] && entry?.attemptId === attemptId && entry.leaseId === leaseId)
            host.sent.delete(requestId);
        });
        const active = new Set(input.leases.filter((_, i) => deadlines[i]).map((l) => l.leaseId));
        return { deadline: host.renew(at), deadlines, reviews: models.snapshot(active) };
      }
      case "review": {
        const { action } = input;
        const holder = host.reviewer(action.requestId);
        const reply = host.update(() => decideReview(ctx, holder, action, models));
        if (action.kind === "dispatch")
          host.sent.set(action.requestId, {
            leaseId: action.leaseId,
            attemptId: action.attemptId,
            holder,
          });
        if (action.kind === "resolve") host.sent.delete(action.requestId);
        if (action.kind !== "auto" && action.kind !== "evaluate" && action.kind !== "takeOver")
          models.drop(action.leaseId);
        return reply;
      }
      case "grantAsk": {
        const agent = host.agents.get(input.registrationId);
        return agent ? host.update(() => grantAsk(ctx, input, agent.harness)) : null;
      }
      case "ask":
        return ask.command(input.input);
      case "registerAsk":
      case "register": {
        const access =
          input.command === "registerAsk" ? accesses.registerAsk() : accesses.register();
        if (input.agent) host.agents.set(access.registrationId, input.agent);
        return access;
      }
      case "list":
        return { accesses: accesses.list() };
      case "feedback":
        return host.update(() => feedback(ctx, input.input));
      case "roster": {
        const rows = ctx.db
          .prepare(`SELECT session_id,substr(harness_version,1,80) AS version,substr(session_label,1,200) AS label,
          COALESCE(last_active,created_at) AS active, last_seen AS seen FROM sessions WHERE left_at IS NULL
          AND COALESCE(last_active,created_at)>=? ORDER BY created_at`)
          .all(ctx.now() - ctx.rosterIdleTtl) as { session_id: string }[];
        return {
          modes: ctx.db
            .prepare(`SELECT profile_id AS profileId, destination_revision AS destinationRevision,
            mode, generation, NOT EXISTS (SELECT 1 FROM schema_hints h WHERE h.profile_id=modes.profile_id AND h.destination_revision=modes.destination_revision) AS offer FROM modes`)
            .all(),
          drafts: ctx.db.prepare("SELECT count(*) FROM feedback_drafts").pluck().get(),
          sessions: rows.flatMap(({ session_id, ...row }) => {
            const registrationId = sessions.registrationFor(session_id);
            if (!registrationId) return [];
            const targets = ctx.db
              .prepare(`SELECT g.generation FROM session_targets t JOIN current_grants g USING(generation)
            WHERE t.session_id=? AND g.registration_id=? AND g.allowed`)
              .pluck()
              .all(session_id, registrationId);
            return [{ registrationId, sessionId: session_id, ...row, targets }];
          }),
        };
      }
      case "renew": {
        const secret = accesses.renew(input.registrationId);
        return secret ? { secret } : null;
      }
      case "revoke":
        accesses.revoke(input.registrationId);
        host.agents.delete(input.registrationId);
        return {};
    }
  }

  const closed = new AbortController();
  control.once("close", () => closed.abort());
  try {
    for await (const line of lines(control, 21 * 1024 * 1024)) {
      if (!control.writable) break;
      told.clear();
      let reply: unknown;
      try {
        reply = await run(host.parse(line));
      } catch {
        // Parser diagnostics may contain credentials.
        reply = null;
      }
      // What the host wrote itself is no news to it, and a ring for it would never end.
      announce(host.ctx, () => {});
      if (!control.writable) break;
      if (!control.write(`${JSON.stringify(reply)}\n`))
        await once(control, "drain", { signal: closed.signal });
    }
  } catch {
    control.destroy();
  } finally {
    models.clear();
  }
}
