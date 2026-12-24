import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { toUSVString } from "node:util";
import { z } from "zod";
import type { AccessRegistry } from "./access.js";
import { auditExport, auditInput } from "./audit-export.js";
import { BROKER_HOST, LEASE_MS } from "./config.js";
import type { listenHttp } from "./http.js";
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
  interruptOpenings,
  lastCovered,
  listGrants,
  opening,
  setProfiles,
} from "./queue.js";
import { decideReview, maintain, maintainLeases, review } from "./review.js";
import type { ServiceSessions } from "./sessions.js";
import { listActivity, readArchive } from "./store/audit.js";
import { digest, queueTransaction, type StoreContext } from "./store/db.js";
import { feedback, feedbackCommand } from "./store/feedback.js";
import { settleQueue } from "./store/requests.js";

const registrationId = z.string().uuid().toLowerCase();
const id = z.string().uuid();
const owner = z.object({ installationId: id, launchNonce: id, childGeneration: id }).strict();
export type Launch = z.infer<typeof owner>;
const value = z
  .string()
  .max(200)
  .refine((s) => !!s.trim() && !s.includes("\0") && toUSVString(s) === s);
const destination = { profileId: value, destinationRevision: value };
const agent = z.object({ harness: value, project: value }).strict();
const profiles = z.array(
  z
    .object({
      ...destination,
      name: value,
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
      operations: z.array(z.string()),
      agents: z.record(registrationId, agent).default({}),
    })
    .strict(),
  z.object({ command: z.literal("heartbeat") }).strict(),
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
      preparing: value.optional(),
      keepPending: z.literal(true).optional(),
    })
    .strict(),
  z.object({ command: z.literal("setProfiles"), profiles }).strict(),
  z.object({ command: z.literal("grants"), after: id.optional() }).strict(),
  z
    .object({
      command: z.literal("decide"),
      generation: id,
      decision: z.enum(["allow", "decline", "withdraw"]),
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
    .object({ command: z.literal("archive"), ...destination, requestId: z.string().max(200) })
    .strict(),
  z
    .object({
      command: z.literal("history"),
      ...destination,
      before: z.object({ decidedAt: z.number().int(), id: z.string() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("register"),
      channel: z.enum(["https", "relay"]),
      agent: agent.optional(),
    })
    .strict(),
  z.object({ command: z.literal("list") }).strict(),
  z.object({ command: z.literal("roster") }).strict(),
  z.object({ command: z.literal("dismissSchema"), ...destination }).strict(),
  feedbackCommand,
  z.object({ command: z.literal("renew"), registrationId }).strict(),
  z.object({ command: z.literal("revoke"), registrationId }).strict(),
  z.object({ command: z.literal("setIdentity"), cert: z.string(), key: z.string() }).strict(),
]);

export function operations(https = false) {
  return command.options
    .map((op) => op.shape.command.value)
    .filter((name) => https || name !== "setIdentity");
}

export function nativeHost(
  ctx: StoreContext,
  control: Duplex,
  launch: Launch,
  https: boolean,
  parser: boolean,
) {
  const identity = owner.parse(launch);
  const agents = new Map<string, z.infer<typeof agent>>();
  // Only this control stream witnessed these handoffs. A fresh service cannot adopt them.
  const sent = new Map<string, { leaseId: string; attemptId: string; holder: string }>();
  const supported = operations(https);
  const message = z.object({ input: command, owner, ownerLease: id.optional() }).strict();
  let ownerLease: string | undefined;
  let accepting = true;
  let deadline = 0;
  let monotonic = 0;
  let wakeUntil = 0;
  function heartbeat() {
    wakeUntil = 0;
    deadline = ctx.now() + LEASE_MS;
    monotonic = performance.now() + LEASE_MS;
    return { deadline };
  }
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
    if (
      !accepting ||
      !control.readable ||
      !control.writable ||
      ready() ||
      JSON.stringify(input.operations) !== JSON.stringify(supported)
    )
      return null;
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
    return { owner: identity, ownerLease, operations: supported, ...heartbeat() };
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
    heartbeat,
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
  testHttps?: typeof listenHttp,
) {
  let https: { fingerprint: string; listener: Awaited<ReturnType<typeof listenHttp>> } | undefined;
  const models = new ModelReviews();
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
      case "heartbeat":
        return host.heartbeat();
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
            .prepare("INSERT OR IGNORE INTO schema_hint_closed VALUES (?)")
            .run(input.profileId);
          return {};
        });
      case "setProfiles":
        return host.update(() => {
          setProfiles(ctx, identity.installationId, input.profiles);
          return {};
        });
      case "grants":
        return host.update(() => listGrants(ctx, input.after));
      case "decide":
        return host.update(() => decide(ctx, input.generation, input.decision));
      case "claim":
        return host.update(() => {
          const row = claim(ctx, host.reviewer(), input, host.parser ? models : undefined);
          if (!row) return null;
          const reply = { ...row, ...rules(ctx, input), parser: host.parser };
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
          !ctx.db
            .prepare(`SELECT 1 FROM profiles p JOIN requests r ON r.profile_id=p.profile_id
          JOIN results k ON k.request_id=r.id
          WHERE p.profile_id=? AND p.destination_revision=? AND r.id=? AND length(k.payload)<=?`)
            .get(input.profileId, input.destinationRevision, input.requestId, 9 * 1024 * 1024)
        )
          return null;
        return readArchive(ctx, input.requestId, input)?.toString("base64") ?? null;
      }
      case "history": {
        if (!hasProfile.get(input.profileId, input.destinationRevision)) return null;
        const entries = listActivity(ctx, input, 21, input.before);
        // A claimed card can outlive its relay. The roster then loses the session,
        // and the host still has the label from when it claimed the card.
        const held = input.before
          ? []
          : ctx.db
              .prepare(`SELECT DISTINCT r.session_id AS sessionId, s.session_label AS label
          FROM requests r JOIN sessions s USING(session_id)
          WHERE r.profile_id=? AND r.destination_revision=? AND r.released=1
          AND r.state IN ('leased','executing') AND s.session_label IS NOT NULL`)
              .all(input.profileId, input.destinationRevision);
        let remaining = MAX_INPUT - 256 - Buffer.byteLength(JSON.stringify(held));
        const page = [];
        for (const entry of entries.slice(0, 20)) {
          const meta = ctx.db
            .prepare(`SELECT json_extract(policy_json,'$.sentCount') AS sentCount,
            json_extract(policy_json,'$.truncated') AS truncated, destination_revision != ? AS previous
            FROM requests WHERE id=? AND released=1 AND profile_id=?`)
            .get(input.destinationRevision, entry.id, input.profileId) as
            | { sentCount: number | null; truncated: number | null; previous: number }
            | undefined;
          if (!meta) throw Error();
          const item = {
            ...entry,
            sentCount: meta.sentCount,
            truncated: meta.truncated === 1,
            ...(meta.previous && { previousDestination: true }),
          };
          remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
          if (remaining < 0) break;
          page.push(item);
        }
        return { page, more: entries.length > page.length, held };
      }
      case "maintain": {
        const deadlines = host.update(() => maintainLeases(ctx, host.reviewer, input.leases));
        input.leases.forEach(({ requestId, attemptId, leaseId }, i) => {
          const entry = host.sent.get(requestId);
          if (!deadlines[i] && entry?.attemptId === attemptId && entry.leaseId === leaseId)
            host.sent.delete(requestId);
        });
        const active = new Set(input.leases.filter((_, i) => deadlines[i]).map((l) => l.leaseId));
        const reviews = models.snapshot(active);
        return input.reviews ? { deadlines, reviews } : deadlines;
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
      case "register": {
        const access = accesses.register(input.channel);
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
            mode, generation, profile_id NOT IN (SELECT profile_id FROM schema_hint_closed) AS offer FROM modes`)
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
      case "setIdentity": {
        if (!testHttps) return null;
        const cert = new X509Certificate(input.cert);
        if (!cert.checkIP(BROKER_HOST) || !cert.checkPrivateKey(createPrivateKey(input.key)))
          return null;
        // A lost reply must not strand the host without the assigned port.
        const fingerprint = cert.fingerprint256;
        if (https && https.fingerprint !== fingerprint) return null;
        https ??= { fingerprint, listener: await testHttps(sessions, accesses, input) };
        return { url: https.listener.url };
      }
    }
  }

  const closed = new AbortController();
  control.once("close", () => closed.abort());
  try {
    for await (const line of lines(control, 21 * 1024 * 1024)) {
      if (!control.writable) break;
      let reply: unknown;
      try {
        reply = await run(host.parse(line));
      } catch {
        // Parser and TLS diagnostics may contain credentials.
        reply = null;
      }
      if (!control.writable) break;
      if (!control.write(`${JSON.stringify(reply)}\n`))
        await once(control, "drain", { signal: closed.signal });
    }
  } catch {
    control.destroy();
  } finally {
    models.clear();
    await https?.listener.close();
  }
}
