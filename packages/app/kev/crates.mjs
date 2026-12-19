// The Rust crates the CycloneDX SBOM of a wheel lists, for every target and build step, so a
// superset of what the wheel links. Each archive is pinned by that SBOM's digest, which the
// wheel's own digest pins, and only supplies licence files: nothing is built from it.
import { execFileSync } from "node:child_process";
import { parse as parseToml } from "smol-toml";

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index#";
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

// The registry crates one SBOM lists. A path crate is the project's own code, covered by the
// wheel's licence; any other source has no digest to pin and stops the build.
export function sbomCrates(sbom, wheel) {
  const found = [];
  for (const c of sbom.components ?? []) {
    const sha256 = c.hashes?.find((h) => h.alg === "SHA-256")?.content;
    if (c.purl?.startsWith("pkg:cargo/") && c.purl.includes("?download_url=file://") && !sha256)
      continue;
    if (
      !c["bom-ref"]?.startsWith(REGISTRY) ||
      !/^[0-9a-f]{64}$/.test(sha256 ?? "") ||
      !SAFE.test(c.name ?? "") ||
      !SAFE.test(c.version ?? "")
    )
      throw Error(`${wheel}: crate ${c.name} ${c.version} has no registry digest`);
    found.push({
      name: c.name,
      version: c.version,
      license: c.licenses?.map((l) => l.expression ?? l.license?.id).join(" AND ") || null,
      sha256,
      file: `crates/${c.name}-${c.version}.crate`,
      url: `https://static.crates.io/crates/${c.name}/${c.name}-${c.version}.crate`,
      wheels: [wheel],
    });
  }
  return found;
}

// Every crate the wheels' SBOMs list, once, in name order.
export function crates(wheelPaths) {
  const all = new Map();
  for (const path of wheelPaths) {
    const wheel = path.split("/").pop();
    const sboms = execFileSync("/usr/bin/unzip", ["-Z1", path], { encoding: "utf8" })
      .split("\n")
      .filter((n) => /^[^/]+\.dist-info\/sboms\/[^/]+\.json$/.test(n));
    for (const member of sboms) {
      const sbom = JSON.parse(execFileSync("/usr/bin/unzip", ["-p", path, member]));
      for (const c of sbomCrates(sbom, wheel)) {
        const seen = all.get(c.file);
        if (seen && seen.sha256 !== c.sha256) throw Error(`${c.file}: two digests in the SBOMs`);
        if (seen) seen.wheels.push(wheel);
        else all.set(c.file, c);
      }
    }
  }
  return [...all.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
}

// The licence and notice files at the top of a crate archive, or in its LICENSES folder. Some
// projects keep their copyright and licence in AUTHORS, as the wheel rule already allows.
export const licenceName = (name) =>
  /^(licen[cs]e|copying|copyright|notice|unlicense|authors)([-._ ].*)?$/i.test(name);

export function licenceFiles(names, crate) {
  const root = `${crate.name}-${crate.version}/`;
  return names.filter((name) => {
    if (!name.startsWith(root)) return false;
    const rel = name.slice(root.length).split("/");
    if (rel.some((p) => p === "" || p === "." || p === "..")) return false;
    return rel.length === 1
      ? licenceName(rel[0])
      : rel.length === 2 && /^licen[cs]es$/i.test(rel[0]);
  });
}

// Where a crate archive says it was published from: its repository and the commit cargo
// recorded. A licence pinned for a crate whose archive ships none must come from there.
export function provenance(files, crate) {
  const root = `${crate.name}-${crate.version}/`;
  const text = (name) => files.find((f) => f.name === `${root}${name}`)?.data.toString("utf8");
  const vcs = JSON.parse(text(".cargo_vcs_info.json") ?? "{}");
  const commit = vcs.git?.sha1;
  const url = parseToml(text("Cargo.toml") ?? "").package?.repository;
  const repository = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    url ?? "",
  )?.[1];
  if (!/^[0-9a-f]{40}$/.test(commit ?? "") || !repository)
    throw Error(`${crate.name} ${crate.version} records no GitHub repository and commit`);
  return { repository, revision: commit, folder: vcs.path_in_vcs ?? "" };
}

// The licence identifiers an SPDX expression names, operators and parentheses left out.
export function licenceIds(expression) {
  return new Set(
    (expression ?? "").split(/[\s()]+/).filter((t) => t && !["AND", "OR", "WITH"].includes(t)),
  );
}

// A pinned licence must come from the repository and commit the archive records, and be a
// licence file in the crate's own folder or one of its parents, never a sibling crate's file.
export function checkPin(pin, origin, crate) {
  const where = `${crate.name} ${crate.version}`;
  if (pin.repository !== origin.repository || pin.revision !== origin.revision)
    throw Error(`${where}: its licence pin is not from ${origin.repository}@${origin.revision}`);
  const name = pin.path.split("/").pop();
  const dir = pin.path.slice(0, -name.length - 1);
  if (!licenceName(name) || !(dir === "" || `${origin.folder}/`.startsWith(`${dir}/`)))
    throw Error(`${where}: ${pin.path} is not a licence file above ${origin.folder || "its root"}`);
  return name;
}
