import { spawn } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { ExecutorConfig } from "./contract.ts";
import {
  type Auth,
  backend,
  type Credentials,
  makeCertificates,
  makeChains,
  startFake,
  statementLimit,
} from "./fake-peer.ts";
import { native as nativeHost } from "./native-adapter.ts";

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
        if (sql.startsWith("SELECT pg_catalog.to_json(datname)")) {
          return reply.send(
            backend.rowDescription([["to_json", 114]]),
            ...["analytics", "bad\nname", "billing"].map((name) =>
              backend.dataRow([JSON.stringify(name)]),
            ),
            backend.commandComplete("SELECT 3"),
            backend.ready("T"),
          );
        }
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
      structure?: "opening" | "health" | "databases",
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
        "SELECT pg_catalog.current_database()",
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
      expect(await check(ca, secret, "my_db.example.com", "databases")).toEqual([
        "analytics",
        "billing",
      ]);
      expect(server.connections[20].simple).toEqual([
        "BEGIN TRANSACTION READ ONLY",
        statementLimit(5000),
        "SELECT pg_catalog.current_database()",
        expect.stringContaining("pg_catalog.has_database_privilege(oid, 'CONNECT')"),
        "ROLLBACK",
      ]);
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

type Reply = true | string | { cause: string; certificate: Presented | null };
type Presented = {
  offered?: { pem: string; signer: Record<string, unknown> };
  missing?: string;
};

// One disposable child, as the app starts it.
async function ask(
  port: number,
  structure: string | null,
  {
    ca,
    password = "",
    host = "db.example.com",
    tls = "verify-full",
    provider,
    wrote,
  }: {
    ca?: string;
    password?: string;
    host?: string;
    tls?: "verify-full" | "require";
    provider?: string;
    wrote?: (roots: string) => void;
  },
): Promise<Reply | number> {
  const cwd = await mkdtemp(join(tmpdir(), "native-trust-"));
  try {
    const conformance = fileURLToPath(
      new URL("../../app/src-tauri/target/debug/examples/conformance", import.meta.url),
    );
    if (provider) await writeFile(join(cwd, "provider.pem"), provider);
    const child = spawn(
      provider ? conformance : app,
      [provider ? "--test-provider" : "--test-connection"],
      { cwd, env: { OPENSSL_CONF: "/dev/null" } },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    const done = once(child, "close");
    child.stdin.end(
      JSON.stringify({
        structure,
        fields: {
          name: "Books",
          host: "127.0.0.1",
          serverName: host,
          port,
          user: "analyst",
          database: "books",
          tls,
        },
        ca: ca && { name: "signer.pem", pem: ca },
        password,
      }),
    );
    const [code] = await done;
    if (tls === "require") expect(await readdir(cwd)).toEqual([]);
    for (const hidden of ["127.0.0.1", "analyst", ...(password ? [password] : [])])
      expect(output.includes(hidden)).toBe(false);
    wrote?.(await readFile(join(cwd, "roots.pem"), "utf8"));
    return code === 0 ? JSON.parse(output) : code;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
const native = process.env.GATEKEEPER_TEST_NATIVE === "1" && process.platform === "darwin";

it.runIf(native)(
  "requires encryption without using the saved authority or server name",
  async () => {
    const { servers, root } = await makeChains("db.example.com");
    const password = randomUUID();
    for (const [credentials, refusal] of [
      [servers.self, "untrusted"],
      [servers.wrong, "verification"],
      [undefined, "noTls"],
    ] as const) {
      const server = await startFake({ tls: () => credentials });
      try {
        const options = { ca: root, password };
        expect(await ask(server.port, null, options)).toBe(refusal);
        expect(server.connections[0].startup).toBeUndefined();
        expect(await ask(server.port, null, { ...options, tls: "require" })).toBe(
          credentials ? true : "noTls",
        );
        const seen = server.connections[1];
        expect(seen.sslRequested).toBe(true);
        expect(seen.tls).toBe(!!credentials);
        expect(seen.servername).toBeFalsy();
        expect(seen.password === password).toBe(!!credentials);
        if (!credentials) expect(seen.startup).toBeUndefined();
      } finally {
        await server.close();
      }
    }
  },
  30000,
);

it.runIf(native)(
  "reads who signed a refused certificate without sending any login",
  async () => {
    const chains = await makeChains("db.example.com");
    const { root, servers } = chains;
    const secret = randomUUID();
    // Each case has its own server, so they run together.
    async function present(
      credentials: Credentials,
      {
        structure = "certificate",
        ca,
        next,
      }: { structure?: string | null; ca?: string; next?: Credentials } = {},
    ) {
      const server = await startFake({
        tls: (index) => (index && next) || credentials,
        auth: () => "scram",
        secret,
      });
      try {
        const reply = await ask(server.port, structure, { ca, password: secret });
        await Promise.all(server.connections.map((seen) => seen.closed));
        // A libpq that stopped any later than today would show a login here.
        for (const seen of server.connections) {
          expect(seen.startup).toBeUndefined();
          expect(seen.password).toBeUndefined();
          expect(seen.proof).toBeUndefined();
        }
        return { reply, connections: server.connections.map((seen) => seen.tls) };
      } finally {
        await server.close();
      }
    }
    const cause = async (credentials: Credentials) => {
      const { reply } = await present(credentials);
      return reply;
    };
    const plain = (name: string) => ({ cause: name, certificate: null });
    const offered = async (credentials: Credentials) => {
      const reply = (await cause(credentials)) as Exclude<Reply, true | string>;
      expect(reply.cause).toBe("untrusted");
      return reply.certificate?.offered;
    };
    const digest = (pem: string) => new X509Certificate(pem).fingerprint256.replaceAll(":", " ");

    await Promise.all([
      // Only the form reads. An opening asked by an agent, and every later check, never does.
      ...[null, "opening", "health"].map(async (structure) =>
        expect(await present(servers.good, { structure })).toEqual({
          reply: "untrusted",
          connections: [false],
        }),
      ),
      (async () => {
        const { reply, connections } = await present(servers.good);
        expect(reply).toEqual({
          cause: "untrusted",
          certificate: {
            offered: {
              pem: root,
              signer: {
                name: "Example Cloud Root CA",
                organization: "Example Cloud",
                from: Date.UTC(2025, 0, 1) / 1000,
                until: Date.UTC(2034, 11, 31) / 1000,
                digest: digest(root),
                selfSigned: false,
              },
            },
          },
        });
        // The refused attempt, the reading, then the name with that signer alone.
        expect(connections).toEqual([false, true, true]);
      })(),
      ...[servers.deep, servers.crowded].map(async (server) =>
        expect((await offered(server))?.pem).toBe(root),
      ),
      (async () => {
        const own = await offered(servers.self);
        expect(own?.pem).toBe(chains.self);
        expect(own?.signer).toMatchObject({ selfSigned: true, digest: digest(chains.self) });
      })(),
      (async () => {
        // Copying a public name gives neither a pass nor a special look.
        const copy = await offered(servers.named);
        expect(copy?.signer).toMatchObject({
          name: "Amazon Root CA 1",
          digest: digest(chains.copy),
        });
      })(),
      (async () => {
        // The window drops the characters that reorder or hide text.
        const { name } = (await offered(servers.strange))!.signer;
        expect(name).toBe("Cloud \u202eAC\u200b");
      })(),
      ...[servers.rootless, servers.alone, servers.decoy].map(async (server, i) =>
        expect(await cause(server)).toEqual({
          cause: "untrusted",
          certificate: {
            missing: ["Example Cloud Root CA", "Example Cloud Issuing CA", "Example Cloud Root CA"][
              i
            ],
          },
        }),
      ),
      // Trust would not help, so nothing is offered.
      ...(
        [
          ["expired", servers.expired],
          ["expired", servers.orphan],
          ["notYetValid", servers.early],
          ["weakSignature", servers.sha1],
          ["weakKey", servers.small],
          ["verification", servers.wrong],
          ["verification", servers.strayed],
          ["untrusted", servers.client],
        ] as const
      ).map(async ([name, server]) => expect(await cause(server)).toEqual(plain(name))),
      // With the authority known, the handshake itself says why, and nothing is read.
      ...(
        [
          ["expired", servers.expired],
          ["notYetValid", servers.early],
          ["weakSignature", servers.sha1],
          ["weakKey", servers.small],
          ["verification", servers.wrong],
          ["verification", servers.strayed],
        ] as const
      ).map(async ([name, server]) => {
        for (const structure of [null, "certificate"]) {
          const { reply, connections } = await present(server, { structure, ca: root });
          expect(reply).toEqual(structure ? plain(name) : name);
          expect(connections).toHaveLength(1);
        }
      }),
      (async () => {
        // Another server answers the reading, and the connection already trusts that one.
        const { reply } = await present(servers.decoy, { ca: chains.copy, next: servers.named });
        expect(reply).toEqual(plain("untrusted"));
      })(),
      // libpq reports this one as a padding error, which used to read as an unknown failure.
      expect(present(servers.named, { structure: "opening" })).resolves.toMatchObject({
        reply: "untrusted",
      }),
    ]);
  },
  30000,
);

it.runIf(native)(
  "offers only the exact names a tunnel can verify, without logging in",
  async () => {
    const names = [
      "instance.cloud.example.com",
      "writer.cloud.example.com",
      "reader.cloud.example.com",
    ];
    const one = names[0]!;
    const many = names.map((n) => `DNS:${n}`);
    const { root, other, servers, alternatives } = await makeChains(one, "DNS", {
      three: [one, ...many.slice(1)],
      mixed: [one, "DNS:other.example.com", many[2]!],
      repeated: [one, `DNS:${one.toUpperCase()}`],
      wild: ["*.example.com"],
      ambiguous: ["example.com", "DNS:*.example.com"],
      address: [one, "IP:192.0.2.18"],
      common: [],
      long: Array.from({ length: 17 }, (_, i) => `${i ? "DNS:" : ""}db${i}.example.com`),
    });
    const ip = await makeChains("192.0.2.18", "IP");
    const secret = randomUUID();
    async function read(credentials: Credentials, ca?: string, provider?: string) {
      const server = await startFake({ tls: () => credentials, auth: () => "scram", secret });
      try {
        const reply = await ask(server.port, "names", { host: "", ca, provider, password: secret });
        for (const seen of server.connections) {
          expect(seen.startup).toBeUndefined();
          expect(seen.password).toBeUndefined();
          expect(seen.proof).toBeUndefined();
        }
        return { reply, sni: server.connections.map((seen) => seen.servername || null) };
      } finally {
        await server.close();
      }
    }
    const offered = (choices: string[], pem: string | null = null, listed = choices) => ({
      reply: { cause: "verification", certificate: { names: { names: listed, choices, pem } } },
    });
    const manual = (hint: string) => ({
      reply: { cause: "verification", certificate: { manual: { names: [hint], issuer: null } } },
    });
    const three = alternatives.three!;
    const sent = { ...three, cert: three.cert + root };
    const only = await read(servers.bare, root);
    expect(only).toMatchObject(offered([one]));
    expect(only.sni).toEqual([null, null, one]);
    expect(await read(servers.good)).toMatchObject(offered([one], root));
    expect(await read(servers.self)).toMatchObject(offered([one], servers.self.cert));
    expect(await read(sent)).toMatchObject(offered(names, root));
    expect(await read(three, root)).toMatchObject({ ...offered(names), sni: [null, null] });
    expect(await read(three)).toMatchObject({
      reply: { certificate: { incomplete: "Example Cloud Root CA" } },
    });
    expect(await read(three, other, root)).toEqual({
      reply: { cause: "untrusted", certificate: null },
      sni: [null],
    });
    // Only the conformance binary can substitute this invented provider's roots.
    expect(await read(servers.bare, undefined, root)).toMatchObject(offered([one]));
    expect(await read(three, undefined, root)).toMatchObject(offered(names));
    expect(await read(alternatives.mixed!, undefined, root)).toMatchObject(
      offered([one, names[2]!], null, [one, "other.example.com", names[2]!]),
    );
    expect(await read(servers.expired, undefined, root)).toMatchObject({
      reply: { cause: "expired", certificate: null },
    });
    expect(await read(alternatives.repeated!, root)).toMatchObject(offered([one]));
    expect(await read(alternatives.address!, root)).toMatchObject(offered([one]));
    expect(await read(alternatives.wild!, root)).toMatchObject(manual("*.example.com"));
    expect(await read(alternatives.ambiguous!, root)).toMatchObject(
      offered(["example.com"], null, ["example.com", "*.example.com"]),
    );
    expect(await read(alternatives.common!, root)).toMatchObject(manual(one));
    expect(await read(alternatives.long!, root)).toMatchObject({
      reply: { cause: "verification", certificate: null },
    });
    expect(await read(ip.servers.bare, ip.root)).toMatchObject(manual("192.0.2.18"));
    // The certificate is replaced between the reading and the click. Only a
    // replacement valid for the chosen name can get as far as SCRAM.
    for (const [tls, ok] of [
      [servers.wrong, false],
      [servers.bare, true],
    ] as const) {
      const server = await startFake({ tls: () => tls, auth: () => "scram", secret });
      try {
        expect(await ask(server.port, "proof", { ca: root, host: one, password: secret })).toEqual(
          ok ? true : { cause: "unproven", certificate: null },
        );
        expect(!!server.connections[0]?.startup).toBe(ok);
        expect(server.connections[0]?.password).toBeUndefined();
      } finally {
        await server.close();
      }
    }
  },
  45000,
);

it.runIf(native)(
  "trusts the roots a provider publishes for that provider's names alone",
  async () => {
    const host = "books.abcdefghijkl.eu-west-1.rds.amazonaws.com";
    const file = "../../app/src-tauri/roots/rds.amazonaws.com.pem";
    const published = await readFile(new URL(file, import.meta.url), "utf8");
    const { root, other, servers } = await makeChains(host);
    const secret = randomUUID();
    async function open(
      credentials: Credentials,
      options: { host?: string; ca?: string; structure?: string; next?: Credentials } = {},
    ) {
      const { structure = null, next, ...draft } = options;
      const server = await startFake({
        tls: (index) => (index && next) || credentials,
        auth: () => "scram",
        secret,
      });
      let roots = "";
      const wrote = (text: string) => {
        roots = text;
      };
      try {
        const reply = await ask(server.port, structure, {
          host,
          password: secret,
          wrote,
          ...draft,
        });
        return { reply, roots, login: server.connections.some((seen) => seen.startup) };
      } finally {
        await server.close();
      }
    }

    // What the app trusts by itself. It reaches this server by address, as through a tunnel.
    const { roots: usual } = await open(servers.bare, { host: "db.example.com" });
    expect(await open(servers.bare)).toEqual({
      reply: "untrusted",
      roots: `${usual}\n${published}`,
      login: false,
    });

    // Only Amazon holds the keys of those roots, so an authority of ours takes their place.
    const ca = `${usual}\n${root}`;
    for (const server of [servers.bare, servers.rootless])
      expect(await open(server, { ca })).toEqual({ reply: true, roots: ca, login: true });
    // Anyone can rent a server of the same provider. It cannot pose as this one.
    expect(
      await open(servers.bare, {
        ca,
        host: "rented.abcdefghijkl.eu-west-1.rds.amazonaws.com",
      }),
    ).toMatchObject({ reply: "verification", login: false });
    expect(await open(servers.bare, { ca: `${usual}\n${other}` })).toMatchObject({
      reply: "untrusted",
      login: false,
    });
    // The form's own look at a refused server counts the same roots as the connection.
    const look = { structure: "certificate", ca, next: servers.bare };
    expect((await open(servers.self, look)).reply).toEqual({
      cause: "untrusted",
      certificate: null,
    });
  },
  30000,
);

it.runIf(native)(
  "accepts a proof only from a server that recognizes the password on its own certificate",
  async () => {
    const { root, other, servers } = await makeChains("db.example.com");
    const secret = randomUUID();
    async function prove(auth: Auth, { ca = root, password = secret, known = secret } = {}) {
      const server = await startFake({ tls: () => servers.good, auth: () => auth, secret: known });
      try {
        const reply = await ask(server.port, "proof", { ca, password });
        const [seen, ...more] = server.connections;
        expect(more).toEqual([]);
        // Never the password, whatever the server asks for.
        expect(seen!.password).toBeUndefined();
        return { reply, proof: seen!.proof, login: !!seen!.startup };
      } finally {
        await server.close();
      }
    }
    const refused = { cause: "unproven", certificate: null };
    const bound = "SCRAM-SHA-256-PLUS";
    expect(await prove("scram")).toEqual({ reply: true, proof: bound, login: true });
    const [clear, md5, none, unbound, blind, typo, stranger] = await Promise.all([
      prove("clear"),
      prove("md5"),
      prove("none"),
      prove("unbound"),
      prove("blind"),
      prove("scram", { password: randomUUID() }),
      prove("scram", { ca: other }),
    ]);
    for (const attempt of [clear, md5, none, unbound])
      expect(attempt).toEqual({ reply: refused, proof: undefined, login: true });
    // An impostor and a mistyped password end the same way: neither side of that can be believed.
    for (const attempt of [blind, typo])
      expect(attempt).toEqual({ reply: refused, proof: bound, login: true });
    expect(stranger).toEqual({ reply: refused, proof: undefined, login: false });
  },
  30000,
);

it.runIf(native)(
  "asks the child for no more than the form needs, and keeps nothing it left on disk",
  async () => {
    const { root, servers } = await makeChains("127.0.0.1", "IP");
    const secret = randomUUID();
    const temporary = await mkdtemp(join(tmpdir(), "native-host-"));
    let auth: Auth = "scram";
    const server = await startFake({ tls: () => servers.good, auth: () => auth, secret });
    const host = (ca?: string) =>
      nativeHost(
        {
          host: "127.0.0.1",
          port: server.port,
          user: "analyst",
          database: "books",
          password: secret,
          tls: { mode: "verify-full", ca },
          connectTimeoutMs: 5000,
        } as ExecutorConfig,
        undefined,
        false,
        temporary,
      );
    const count = () => server.connections.length;
    const open = host();
    const trusting = host(root);
    try {
      // An agent's opening and a file the person chose connect once and read nothing.
      expect(await open.probe()).toBe(false);
      expect(count()).toBe(1);
      expect(await open.form("chosen")).toEqual({ cause: "untrusted", certificate: null });
      expect(count()).toBe(2);
      expect(await open.form("read")).toMatchObject({
        cause: "untrusted",
        certificate: { offered: { pem: root } },
      });
      expect(count()).toBe(5);
      // A certificate for the loopback address itself still offers the signer alone.
      expect(await ask(server.port, "names", { host: "" })).toMatchObject({
        cause: "untrusted",
        certificate: { offered: { pem: root } },
      });
      expect(server.connections.every((seen) => !seen.startup)).toBe(true);
      // The proof demands the binding. An ordinary login under the same signer does without it.
      expect(await trusting.probe()).toBe(true);
      expect(await trusting.form("proof")).toBe(true);
      auth = "unbound";
      expect(await trusting.probe()).toBe(true);
      expect(await trusting.form("proof")).toEqual({ cause: "unproven", certificate: null });
      expect(server.connections.at(-1)!.proof).toBeUndefined();
      expect(await readdir(temporary)).toEqual([]);
    } finally {
      await open.close();
      await trusting.close();
      await server.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  30000,
);
