import { spawn } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { backend, makeCertificates, startFake, statementLimit } from "./fake-peer.ts";

const app = fileURLToPath(
  new URL("../../app/src-tauri/target/release/gatekeeper-app", import.meta.url),
);

it.runIf(process.env.GATEKEEPER_TEST_NATIVE === "1" && process.platform === "darwin")(
  "checks TLS and the login in a disposable native session",
  async () => {
    const { ca, otherCa, forIp, forName } = await makeCertificates();
    const secret = randomUUID();
    const server = await startFake({
      tls(index) {
        if (index === 10) return undefined;
        if (index === 14) return "stall";
        return index === 1 || index === 7 || index >= 18 ? forName : forIp;
      },
      beforeAuth(seen, reply) {
        const code = seen.index === 5 ? "28P01" : ["3D000", "53300", "XX000"][seen.index - 11];
        if (code) {
          reply.send(backend.error(code, secret, "FATAL"));
          return false;
        }
      },
      onSimple(sql, reply, seen) {
        if (sql === statementLimit(5000)) {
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
      pem?: string | null,
      password: string = secret,
      serverName = "",
      structure?: "opening" | "health",
      port = server.port,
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
        let errors = "";
        process.stderr.on("data", (chunk) => {
          errors += chunk;
        });
        const done = once(process, "close");
        process.stdin.end(
          JSON.stringify({
            structure,
            pinned: structure === "opening",
            fields: {
              name: "Billing",
              host: "127.0.0.1",
              serverName,
              port,
              user: "analyst",
              database: "ledger",
              tls: pem === null ? "disable" : "verify-full",
            },
            ca: pem && { name: "root.pem", pem },
            password,
          }),
        );
        const [code] = await done;
        if (pem !== null) {
          const roots = await readFile(join(cwd, "roots.pem"), "utf8");
          if (pem === undefined) expect(new X509Certificate(roots).ca).toBe(true);
          else expect(roots).toBe(pem);
        }
        for (const hidden of [secret, "127.0.0.1", "analyst", "ledger"])
          expect((output + errors).includes(hidden)).toBe(false);
        if (code === 0) return JSON.parse(output);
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
        statementLimit(5000),
        "ROLLBACK",
      ]);
      await first.closed;
      expect(await check(ca)).toBe("verification");
      expect(await check(otherCa)).toBe("untrusted");
      expect(await check(ca, "")).toBe("login");
      expect(await check(ca)).toBe("unknown");
      expect(await check(ca)).toBe("login");
      // Only a login failure asks for a profile change.
      expect(await check(ca)).toBe("unknown");
      expect(await check(ca, secret, "localhost")).toBe(true);
      expect(await check(ca, secret, "localhost")).toBe("verification");
      expect(await check(ca, secret, "localhost", "opening")).toBe("verification");
      expect(server.connections).toHaveLength(10);
      expect(server.connections[9].password).toBeUndefined();
      expect(server.connections[9].simple).toEqual([]);
      expect(server.connections[8].password).toBeUndefined();
      expect(server.connections[8].simple).toEqual([]);
      expect(await check(ca)).toBe("noTls");
      expect(server.connections[10].password).toBeUndefined();
      expect(await check(ca)).toBe("database");
      expect(await check(ca, secret, "", "health")).toBe("busy");
      expect(await check(ca)).toBe("unknown");
      expect(await check(ca)).toBe("unreachable");
      expect(await check()).toBe("untrusted");
      expect(server.connections[15].password).toBeUndefined();
      expect(await check(ca, "", "", "health")).toBe("login");
      expect(await check(null, "", "", "opening")).toBe("login");
      expect(await check(ca, secret, "my_db.example.com")).toBe(true);
      expect(await check(ca, secret, "other_db.example.com")).toBe("verification");
      expect(server.connections[19].password).toBeUndefined();
    } finally {
      await server.close();
    }
    expect(await check(ca)).toBe("unreachable");
    const disposable = Number(process.env.GATEKEEPER_DISPOSABLE_PG_PORT);
    if (disposable) {
      expect(
        Number.isInteger(disposable) &&
          disposable >= 10240 &&
          disposable <= 65535 &&
          disposable !== 54329,
      ).toBe(true);
      expect(await check(ca, "", "", undefined, disposable)).toBe("noTls");
    }
  },
  20000,
);
