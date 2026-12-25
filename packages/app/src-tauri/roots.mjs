import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { isDeepStrictEqual } from "node:util";

const version = readFileSync(new URL("./service-node-version", import.meta.url), "utf8").trim();
if (process.versions.node !== version) throw Error(`Node ${version} required`);

const out = process.argv[2];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Changing the service runtime must not silently change which database servers we trust.
const roots = rootCertificates.join("\n");
const expected = "f65b49101e3ee627d21073de1368a495a36fd3fc75a3b368a932889a2cd75c84";
if (sha256(roots) !== expected)
  throw Error("Unexpected PostgreSQL TLS roots. Review the certificate changes.");
writeFileSync(join(out, "roots.pem"), roots);

// Nor must the file of a provider. Its name is the only domain its roots may vouch for.
const reviewed = {
  "rds.amazonaws.com.pem": "90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b",
  "supabase.co.pem": "700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7",
  "supabase.com.pem": "700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7",
};
const folder = new URL("./roots/", import.meta.url);
const files = readdirSync(folder).map((file) => [
  file,
  readFileSync(new URL(file, folder), "utf8"),
]);
const found = Object.fromEntries(files.map(([file, pem]) => [file, sha256(pem)]));
if (!isDeepStrictEqual(found, reviewed))
  throw Error(
    `Unexpected provider roots in ${Object.keys(found)}. Review the certificate changes.`,
  );
// These strings read the same in Rust, so the build embeds exactly what was checked.
const published = files.map(([file, pem]) => [file.replace(/\.pem$/, ""), pem]);
writeFileSync(join(out, "published.rs"), `&${JSON.stringify(published)}`);
