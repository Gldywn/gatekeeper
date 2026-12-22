import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";

// Only Cargo's sparse index and locked archives cross into the new home. Never
// reuse extracted sources, configuration, executables or links from the cache.
const registry = "index.crates.io-1949cf8c6b5b557f";
const source = join(realpathSync(process.env.HOME), ".cargo/registry");
const home = process.env.CARGO_HOME;

function readCache(path) {
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error("Invalid cache file.");
  return readFileSync(path);
}

function save(path, bytes) {
  const file = join(home, "registry", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function indexEntry(name) {
  if (name.length <= 2) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

try {
  mkdirSync(home, { mode: 0o700 });
  const lock = parse(readFileSync("packages/app/src-tauri/Cargo.lock", "utf8"));
  save(`index/${registry}/config.json`, '{"dl":"https://static.crates.io/crates"}');
  for (const pkg of lock.package) {
    if (!pkg.source && pkg.name === "gatekeeper-app") continue;
    if (
      pkg.source !== "registry+https://github.com/rust-lang/crates.io-index" ||
      !/^[\w-]+$/.test(pkg.name) ||
      !/^[\w.+-]+$/.test(pkg.version)
    )
      throw Error("Unexpected Cargo source.");
    const entry = `index/${registry}/.cache/${indexEntry(pkg.name.toLowerCase())}`;
    save(entry, readCache(join(source, entry)));
    // Cargo selects the archives for this Mac. The lock also lists other platforms.
    const archive = `cache/${registry}/${pkg.name}-${pkg.version}.crate`;
    const path = join(source, archive);
    if (!existsSync(path)) continue;
    const bytes = readCache(path);
    if (createHash("sha256").update(bytes).digest("hex") !== pkg.checksum) {
      console.error(`Cached ${pkg.name} ${pkg.version} does not match Cargo.lock.`);
      process.exit(1);
    }
    save(archive, bytes);
  }
} catch {
  console.error(
    "Could not prepare the Cargo cache. Check the local crates.io index and Cargo.lock.",
  );
  process.exitCode = 1;
}
