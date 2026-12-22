import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";

const version = readFileSync(new URL("./service-node-version", import.meta.url), "utf8").trim();
if (process.versions.node !== version) throw Error(`Node ${version} required`);

// Changing the service runtime must not silently change which database servers we trust.
const roots = rootCertificates.join("\n");
const expected = "f65b49101e3ee627d21073de1368a495a36fd3fc75a3b368a932889a2cd75c84";
if (createHash("sha256").update(roots).digest("hex") !== expected)
  throw Error("Unexpected PostgreSQL TLS roots. Review the certificate changes.");
process.stdout.write(roots);
