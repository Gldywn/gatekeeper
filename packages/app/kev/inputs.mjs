import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";

export const KEV = import.meta.dirname;
export const ROOT = resolve(KEV, "../../..");
export const BUILD = join(ROOT, ".scratch/kev-build");
export const INPUTS = join(BUILD, "inputs");
// The weights kev:check --model and kev:proof read. The app keeps its own copy elsewhere.
export const MODELS = join(BUILD, "models");

// Every build input with the relative path it is stored under in INPUTS.
export function inputs(manifest = JSON.parse(readFileSync(join(KEV, "helper.json"), "utf8"))) {
  const base = (url) => decodeURIComponent(new URL(url).pathname.split("/").pop());
  const list = [
    { file: base(manifest.python.url), ...manifest.python },
    { file: base(manifest.python.notices.url), ...manifest.python.notices },
    ...manifest.python.sources.files.map((f) => ({ file: `cpython/${f.path}`, ...f })),
    ...manifest.spdx.files.map((f) => ({ file: `spdx/${f.path}`, ...f })),
    { file: base(manifest.uv.url), ...manifest.uv },
    ...manifest.kev.files.map((f) => ({ file: `kev/${f.path}`, ...f })),
    ...manifest.wheels.map((w) => ({ file: `wheels/${base(w.url)}`, ...w })),
    ...manifest.licenses.map((l) => ({ file: `licenses/${l.distribution}/LICENSE`, ...l })),
    ...manifest.crateLicenses.map((l) => ({
      file: `licenses/crates/${l.crate}-${l.version}/${l.path.split("/").pop()}`,
      ...l,
    })),
  ];
  for (const i of list) {
    if (!/^[0-9a-f]{64}$/.test(i.sha256) || !Number.isSafeInteger(i.size) || i.size < 0)
      throw Error(`malformed manifest entry: ${i.file}`);
    if (new URL(i.url).protocol !== "https:") throw Error(`not HTTPS: ${i.url}`);
    if (i.file.split("/").some((part) => part === ".." || part === "" || part.startsWith(".")))
      throw Error(`unsafe input path: ${i.file}`);
  }
  if (new Set(list.map((i) => i.file)).size !== list.length) throw Error("duplicate input path");
  return list;
}

export function walk(dir, visit, base = dir) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    visit(path, relative(base, path), stat);
    if (stat.isDirectory()) walk(path, visit, base);
  }
}

// A bundle's regular files in the order and shape the app's installer pins: path from the
// bundle's parent, size and digest.
export function bundleFiles(app) {
  const files = [];
  walk(app, (path, rel, stat) => {
    if (!stat.isFile()) return;
    const bytes = readFileSync(path);
    files.push({
      path: `${basename(app)}/${rel.split(sep).join("/")}`,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  });
  return files;
}

export async function digest(path) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest("hex") };
}

export async function matches(path, input) {
  try {
    const { size, sha256 } = await digest(path);
    return (input.size == null || size === input.size) && sha256 === input.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
