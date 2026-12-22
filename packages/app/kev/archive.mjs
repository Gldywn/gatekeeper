// The app pins pin.json, so only a bundle that passes every signing check is archived.
// Stapling adds a file: a release runs this again on the stapled bundle.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleFiles, digest, KEV } from "./inputs.mjs";
import { OUT } from "./variant.mjs";

const APP = join(OUT, "GatekeeperKev.app");
const ZIP = join(OUT, "GatekeeperKev.zip");
const inventory = JSON.parse(readFileSync(join(OUT, "inventory.json"), "utf8"));

execFileSync("/bin/bash", [join(KEV, "../scripts/sign.sh"), APP, "--verify"], { stdio: "inherit" });
const info = spawnSync("/usr/bin/codesign", ["-dvvv", APP], { encoding: "utf8" }).stderr;
const field = (key) => info.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1];

const files = bundleFiles(APP);
const names = files.map((f) => `${f.path}\n`).join("");
rmSync(ZIP, { force: true });
execFileSync("/usr/bin/zip", ["-X", "-D", "-q", "-@", ZIP], { cwd: OUT, input: names });
if (
  execFileSync("/usr/bin/unzip", ["-Z1", ZIP], { encoding: "utf8", maxBuffer: 1 << 26 }) !== names
)
  throw Error("the ZIP does not list the files in inventory order");
const archive = await digest(ZIP);
const team = field("TeamIdentifier");
const cdhash = field("CDHash");
const bytes = files.reduce((n, f) => n + f.size, 0);
const signature = { team: team === "not set" ? null : team, cdhash };
writeFileSync(
  join(OUT, "inventory.json"),
  `${JSON.stringify({ ...inventory, signature, archive, bytes, files }, null, 1)}\n`,
);
writeFileSync(join(OUT, "pin.json"), `${JSON.stringify({ ...archive, cdhash, bytes })}\n`);
console.log(`${ZIP}\n${archive.size} bytes, sha256 ${archive.sha256}`);
console.log(`${files.length} files, team ${team}, cdhash ${cdhash}`);
