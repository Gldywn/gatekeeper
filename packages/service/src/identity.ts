import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

const version = spawnSync("openssl", ["version"], { encoding: "utf8" });
export const hasOpenSSL = Number(/^OpenSSL (\d+)\./.exec(version.stdout ?? "")?.[1]) >= 3;

// Scope the root to this client. Neither the system nor the test runner trusts it.
export function trustLocal(ca: Buffer): FetchLike {
  return (url, init) =>
    new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          ca,
          servername: "",
          method: init?.method,
          headers: Object.fromEntries(new Headers(init?.headers)),
          signal: init?.signal ?? undefined,
          agent: false,
        },
        (res) => {
          resolve(
            new Response(Readable.toWeb(res) as ReadableStream, {
              status: res.statusCode,
              headers: res.headers as Record<string, string>,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(init?.body);
    });
}

// Only the public root, leaf and service key survive issuance. Renewal replaces all three.
export async function issueIdentity(parent = tmpdir(), ip = "127.0.0.1") {
  const dir = mkdtempSync(join(parent, "gk-ca-"));
  const password = randomBytes(49);
  for (let i = 0; i < 48; i++) password[i] = 33 + (password[i] & 63);
  password[48] = 10;

  async function openssl(...args: string[]) {
    // OpenSSL probes stdin as a terminal when no controlling terminal exists.
    const child = spawn("openssl", args, {
      cwd: dir,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH, OPENSSL_CONF: "/dev/null" },
    });
    const pipe = child.stdio[3];
    if (!pipe || !("end" in pipe)) throw new Error();
    pipe.on("error", () => {}).end(password);
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error("Could not issue the service certificate.");
  }

  try {
    // A crash can leave temporary files. Never write an unencrypted signing key.
    writeFileSync(
      join(dir, "extensions"),
      `[req]
encrypt_key=yes
distinguished_name=dn
[dn]
[root]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign
subjectKeyIdentifier=hash
[service]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:${ip}
authorityKeyIdentifier=keyid
`,
    );
    await openssl(
      "req",
      "-new",
      "-x509",
      "-config",
      "extensions",
      "-extensions",
      "root",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-passout",
      "fd:3",
      "-keyout",
      "issuer",
      "-subj",
      "/CN=Gatekeeper Local CA",
      "-days",
      "365",
      "-out",
      "ca.pem",
    );
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(join(dir, "public"), publicKey.export({ type: "spki", format: "pem" }));
    await openssl(
      "x509",
      "-new",
      "-force_pubkey",
      "public",
      "-subj",
      "/CN=Gatekeeper",
      "-passin",
      "fd:3",
      "-CA",
      "ca.pem",
      "-CAkey",
      "issuer",
      "-set_serial",
      "1",
      "-extfile",
      "extensions",
      "-extensions",
      "service",
      "-days",
      "365",
      "-out",
      "cert.pem",
    );
    return {
      ca: readFileSync(join(dir, "ca.pem")),
      cert: readFileSync(join(dir, "cert.pem")),
      key: privateKey.export({ type: "pkcs8", format: "pem" }),
    };
  } finally {
    password.fill(0);
    rmSync(dir, { recursive: true, force: true });
  }
}
