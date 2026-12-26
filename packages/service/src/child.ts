import { createPrivateKey, createPublicKey } from "node:crypto";
import { Socket } from "node:net";
import { postgresInput } from "./postgres-input.js";
import { startAppService } from "./service.js";
import { UnsupportedSchema } from "./store/db.js";
import { SERVER_IDENTITY } from "./version.js";

async function start() {
  process.umask(0o077);
  if (process.argv.length !== 2 || process.versions.node.split(".")[0] !== "26") throw Error();
  if (process.execArgv.length !== 1 || process.execArgv[0] !== "--disable-sigusr1") throw Error();
  const control = new Socket({ fd: 3, readable: true, writable: true });
  // The host waits for readiness before sending the first administrative command.
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of control.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 65536) throw Error();
    chunks.push(chunk);
    if (chunk.at(-1) === 10) break;
  }
  const { launch, stateDir, socketDir, seed, askKey, version } = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  );
  if (version !== SERVER_IDENTITY.version) throw Error();
  // RFC 8410 PKCS#8 wrapper for the private Ed25519 seed from the host.
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = Array.from(
    createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32),
  );
  await startAppService({
    stateDir,
    socketDir,
    key,
    version,
    control,
    launch,
    askKey: Buffer.from(askKey),
    queueBusy: () => {
      process.exitCode = 75;
    },
  });
  const parser = postgresInput("SELECT 1") === "SELECT $1";
  control.write(
    `${JSON.stringify({ protocol: 1, pid: process.pid, launch, publicKey, parser })}\n`,
  );
}
// The host keeps no stderr from this process: 75 tells it the store is busy, 65 that the store
// comes from another version, which no retry fixes.
void start().catch((error) =>
  process.exit(process.exitCode === 75 ? 75 : error instanceof UnsupportedSchema ? 65 : 1),
);
