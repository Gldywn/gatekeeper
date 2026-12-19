// Rewrites inventory.json for the signed helper and writes its ZIP in the same order, without
// directory entries: the app's installer compares `unzip -Z1` with its pins line by line.
// Stapling adds a file, so a release runs it again on the stapled bundle.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD, bundleFiles, digest } from "./inputs.mjs";

const OUT = join(BUILD, "out");
const APP = join(OUT, "GatekeeperKev.app");
const ZIP = join(OUT, "GatekeeperKev.zip");
const inventory = JSON.parse(readFileSync(join(OUT, "inventory.json"), "utf8"));

const info = spawnSync("/usr/bin/codesign", ["-dvvv", APP], { encoding: "utf8" }).stderr;
const field = (key) => info.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1];
// The linker's ad hoc signature names the executable, not the bundle.
if (field("Identifier") !== inventory.identifier)
  throw Error("the helper is not signed; run sign.sh");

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
writeFileSync(
  join(OUT, "inventory.json"),
  `${JSON.stringify(
    {
      ...inventory,
      signature: { team: team === "not set" ? null : team, cdhash: field("CDHash") },
      archive,
      bytes: files.reduce((n, f) => n + f.size, 0),
      files,
    },
    null,
    1,
  )}\n`,
);
console.log(`${ZIP}\n${archive.size} bytes, sha256 ${archive.sha256}`);
console.log(`${files.length} files, team ${team}, cdhash ${field("CDHash")}`);
