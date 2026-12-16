import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { toUSVString } from "node:util";
import { z } from "zod";
import { BROKER_HOST, LEASE_MS } from "../src/config.js";
import { queueTransaction, type StoreContext } from "../src/store/db.js";
import { settleQueue } from "../src/store/requests.js";
import type { AccessRegistry } from "./access.js";
import type { listenHttp } from "./http.js";
import { lines } from "./private.js";
import { claim, decide, listGrants, setProfiles } from "./queue.js";
import type { ServiceSessions } from "./sessions.js";

const registrationId = z.string().uuid().toLowerCase();
const id = z.string().uuid();
const owner = z.object({ installationId: id, launchNonce: id, childGeneration: id }).strict();
export type Launch = z.infer<typeof owner>;
const value = z
  .string()
  .max(200)
  .refine((s) => !!s.trim() && !s.includes("\0") && toUSVString(s) === s);
const destination = { profileId: value, destinationRevision: value };
const profiles = z.array(z.object({ ...destination, name: value }).strict());
const command = z.discriminatedUnion("command", [
  z.object({ command: z.literal("attach"), profiles, operations: z.array(z.string()) }).strict(),
  z.object({ command: z.literal("heartbeat") }).strict(),
  z.object({ command: z.literal("setProfiles"), profiles }).strict(),
  z.object({ command: z.literal("grants"), after: id.optional() }).strict(),
  z
    .object({
      command: z.literal("decide"),
      generation: id,
      decision: z.enum(["allow", "decline", "withdraw"]),
    })
    .strict(),
  z.object({ command: z.literal("claim"), ...destination }).strict(),
  z.object({ command: z.literal("register"), channel: z.enum(["https", "relay"]) }).strict(),
  z.object({ command: z.literal("list") }).strict(),
  z.object({ command: z.literal("roster") }).strict(),
  z.object({ command: z.literal("renew"), registrationId }).strict(),
  z.object({ command: z.literal("revoke"), registrationId }).strict(),
  z.object({ command: z.literal("setIdentity"), cert: z.string(), key: z.string() }).strict(),
]);

export function operations(https = false) {
  return command.options
    .map((op) => op.shape.command.value)
    .filter((name) => https || name !== "setIdentity");
}

export function nativeHost(ctx: StoreContext, control: Duplex, launch: Launch, https: boolean) {
  const identity = owner.parse(launch);
  const supported = operations(https);
  const message = z.object({ input: command, owner, ownerLease: id.optional() }).strict();
  let ownerLease: string | undefined;
  let deadline = 0;
  let monotonic = 0;
  function heartbeat() {
    deadline = ctx.now() + LEASE_MS;
    monotonic = performance.now() + LEASE_MS;
    return { deadline };
  }
  function ready() {
    if (deadline && (ctx.now() >= deadline || performance.now() >= monotonic)) deadline = -1;
    return deadline > 0 && control.readable && control.writable;
  }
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
      !control.readable ||
      !control.writable ||
      ready() ||
      JSON.stringify(input.operations) !== JSON.stringify(supported)
    )
      return null;
    queueTransaction(ctx, () => {
      // Only a review lease proves the previous child did not send the SQL.
      ctx.db.exec("UPDATE requests SET lease_expires_at = 0 WHERE state = 'leased'");
      settleQueue(ctx);
      setProfiles(ctx, identity.installationId, input.profiles);
    });
    // Even on the same stream a buffered command from before sleep must stay fenced.
    ownerLease = randomUUID();
    return { owner: identity, ownerLease, operations: supported, ...heartbeat() };
  }
  function update(action: () => unknown) {
    return queueTransaction(ctx, () => {
      settleQueue(ctx);
      const result = action();
      if (!ready()) throw new Error();
      return result;
    });
  }
  return { ctx, identity, parse, ready, attach, heartbeat, update };
}

export async function serveAdmin(
  host: ReturnType<typeof nativeHost>,
  control: Duplex,
  sessions: ServiceSessions,
  accesses: AccessRegistry,
  testHttps?: typeof listenHttp,
) {
  let https: { fingerprint: string; listener: Awaited<ReturnType<typeof listenHttp>> } | undefined;
  async function run(input: z.infer<typeof command>) {
    if (input.command === "attach") return host.attach(input);
    if (!host.ready()) return null;
    const { ctx, identity } = host;
    switch (input.command) {
      case "heartbeat":
        return host.heartbeat();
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
        return host.update(() => claim(ctx, identity.childGeneration, input));
      case "register":
        return accesses.register(input.channel);
      case "list":
        return { accesses: accesses.list() };
      case "roster": {
        const rows = ctx.db
          .prepare(`SELECT session_id,substr(harness_version,1,80) AS version,substr(session_label,1,200) AS label,
          COALESCE(last_active,created_at) AS active, last_seen AS seen FROM sessions WHERE left_at IS NULL
          AND COALESCE(last_active,created_at)>=? ORDER BY created_at`)
          .all(ctx.now() - ctx.rosterIdleTtl) as { session_id: string }[];
        return {
          sessions: rows.flatMap(({ session_id, ...row }) => {
            const registrationId = sessions.registrationFor(session_id);
            return registrationId ? [{ registrationId, ...row }] : [];
          }),
        };
      }
      case "renew": {
        const secret = accesses.renew(input.registrationId);
        return secret ? { secret } : null;
      }
      case "revoke":
        accesses.revoke(input.registrationId);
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
    for await (const line of lines(control)) {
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
    await https?.listener.close();
  }
}
