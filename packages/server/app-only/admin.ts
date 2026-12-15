import { createPrivateKey, X509Certificate } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { BROKER_HOST } from "../src/config.js";
import type { AccessRegistry } from "./access.js";
import type { listenHttp } from "./http.js";
import { lines } from "./private.js";
import type { ServiceSessions } from "./sessions.js";

const registrationId = z.string().uuid().toLowerCase();
const command = z.discriminatedUnion("command", [
  z.object({ command: z.literal("register"), channel: z.enum(["https", "relay"]) }).strict(),
  z.object({ command: z.literal("list") }).strict(),
  z.object({ command: z.literal("renew"), registrationId }).strict(),
  z.object({ command: z.literal("revoke"), registrationId }).strict(),
  z.object({ command: z.literal("setIdentity"), cert: z.string(), key: z.string() }).strict(),
]);

export async function serveAdmin(
  control: Duplex,
  sessions: ServiceSessions,
  accesses: AccessRegistry,
  testHttps?: typeof listenHttp,
) {
  let https: { fingerprint: string; listener: Awaited<ReturnType<typeof listenHttp>> } | undefined;
  async function run(input: z.infer<typeof command>) {
    switch (input.command) {
      case "register":
        return accesses.register(input.channel);
      case "list":
        return { accesses: accesses.list() };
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
        reply = await run(command.parse(JSON.parse(line)));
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
