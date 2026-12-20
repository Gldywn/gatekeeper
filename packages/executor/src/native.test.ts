import { spawn } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { backend, makeCertificates, startFake } from "./fake-peer.ts";

const app = fileURLToPath(
  new URL("../../app/src-tauri/target/release/gatekeeper-app", import.meta.url),
);

it.runIf(process.env.GATEKEEPER_TEST_NATIVE === "1" && process.platform === "darwin")(
  "checks TLS and the login in a disposable native session",
  async () => {
    const { ca, otherCa, forIp, forName } = await makeCertificates();
    const secret = randomUUID();
    const server = await startFake({
      tls: (index) => (index === 1 || index === 7 ? forName : forIp),
      beforeAuth(seen, reply) {
        if (seen.index === 5) {
          reply.send(backend.error("28P01", secret, "FATAL"));
          return false;
        }
      },
      onSimple(sql, reply, seen) {
        if (sql.startsWith("SET LOCAL statement_timeout")) {
          if (seen.index === 4) return reply.destroy();
          if (seen.index === 6)
            return reply.send(backend.error("42501", secret), backend.ready("E"));
        }
        reply.send(
          backend.commandComplete(sql.split(" ")[0]),
          backend.ready(sql === "ROLLBACK" ? "I" : "T"),
        );
      },
    });
    async function check(
      pem?: string,
      password: string = secret,
      serverName = "",
      opening = false,
    ) {
      const cwd = await mkdtemp(join(tmpdir(), "native-probe-"));
      try {
        const process = spawn(app, ["--test-connection"], {
          cwd,
          env: { OPENSSL_CONF: "/dev/null" },
        });
        let output = "";
        process.stdout.on("data", (chunk) => {
          output += chunk;
        });
        process.stderr.resume();
        const done = once(process, "close");
        process.stdin.end(
          JSON.stringify({
            ...(opening ? { structure: "opening", pinned: true } : {}),
            fields: {
              name: "Billing",
              host: "127.0.0.1",
              serverName,
              port: server.port,
              user: "analyst",
              database: "ledger",
              tls: "verify-full",
            },
            ca: pem && { name: "root.pem", pem },
            password,
          }),
        );
        const [code] = await done;
        const roots = await readFile(join(cwd, "roots.pem"), "utf8");
        if (pem === undefined) expect(new X509Certificate(roots).ca).toBe(true);
        else expect(roots).toBe(pem);
        expect(output.includes(secret)).toBe(false);
        if (code === 0) return JSON.parse(output) ?? "rejected";
        return code;
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
    try {
      expect(await check(ca)).toBe(true);
      const first = server.connections[0];
      expect(first.tls).toBe(true);
      expect(first.password === secret).toBe(true);
      expect(first.simple).toEqual([
        "BEGIN TRANSACTION READ ONLY",
        "SET LOCAL statement_timeout = 5000",
        "ROLLBACK",
      ]);
      await first.closed;
      expect(await check(ca)).toBe(1);
      expect(await check(otherCa)).toBe(1);
      expect(await check(ca, "")).toBe(1);
      expect(await check(ca)).toBe(1);
      expect(await check(ca)).toBe("rejected");
      // Only a login failure asks for a profile change.
      expect(await check(ca)).toBe(1);
      expect(await check(ca, secret, "localhost")).toBe(true);
      expect(await check(ca, secret, "localhost")).toBe(1);
      expect(await check(ca, secret, "localhost", true)).toBe(false);
      expect(server.connections).toHaveLength(10);
      expect(server.connections[9].password).toBeUndefined();
      expect(server.connections[9].simple).toEqual([]);
      expect(server.connections[8].password).toBeUndefined();
      expect(server.connections[8].simple).toEqual([]);
      expect(await check()).toBe(1);
      expect(server.connections[10].password).toBeUndefined();
    } finally {
      await server.close();
    }
  },
  20000,
);
