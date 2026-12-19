// Derives the helper's wheel list from Kev's uv.lock. kev:build runs the same derivation on
// the pinned lock and refuses a helper.json whose wheels differ.
// Usage: node kev/lock.mjs <path to uv.lock at the pinned Kev revision>
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";

// The packages the MLX scorer imports at run time. Kev's project dependencies also list
// training packages (accelerate, datasets, peft, scikit-learn) that this path never imports.
const ROOTS = ["torch", "transformers", "mlx-lm", "numpy", "pydantic"];
// Wheel tags below are for CPython 3.13; refuse a manifest that pins another interpreter.
const PYTHON = JSON.parse(readFileSync(new URL("./helper.json", import.meta.url), "utf8")).python;
if (!PYTHON.version.startsWith("3.13.")) throw Error(`lock.mjs supports CPython 3.13 only`);
const ENV = {
  sys_platform: "darwin",
  platform_machine: "arm64",
  platform_system: "Darwin",
  python_full_version: PYTHON.version,
  python_version: "3.13",
  implementation_name: "cpython",
  platform_python_implementation: "CPython",
  os_name: "posix",
  extra: "",
};
const MACOS = [14, 0];
const QUARANTINE_MS = 7 * 24 * 3600 * 1000;

const version = (s) => s.split(".").map(Number);
const compare = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

// Only the flat `a op 'b' [and|or ...]` markers this lock uses. Anything else stops the run.
export function marker(text, env = ENV) {
  return text.split(" or ").some((all) =>
    all.split(" and ").every((clause) => {
      const m = /^(\w+) (==|!=|<|<=|>|>=) '([^']*)'$/.exec(clause.trim());
      if (!m || !(m[1] in env)) throw Error(`unsupported marker: ${text}`);
      const [, name, op, want] = m;
      const have = env[name];
      const c = name.includes("version") ? compare(version(have), version(want)) : null;
      if (op === "==") return c === null ? have === want : c === 0;
      if (op === "!=") return c === null ? have !== want : c !== 0;
      if (c === null) throw Error(`unsupported marker: ${text}`);
      return { "<": c < 0, "<=": c <= 0, ">": c > 0, ">=": c >= 0 }[op];
    }),
  );
}

// The wheel pip would pick on macOS 14 arm64 for CPython 3.13: the most specific
// interpreter and ABI, then the newest platform tag that still runs on macOS 14.
export function pick(wheels) {
  const ranked = [];
  for (const w of wheels) {
    const file = decodeURIComponent(w.url.split("/").pop());
    const [, , , pyTag, abi, platTag] =
      /^(.+?)-(.+)-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(file) ?? [];
    if (!platTag) continue;
    const py = pyTag.split(".");
    const abiRank =
      abi === "cp313" && py.includes("cp313")
        ? 2
        : abi === "abi3" && py.some((t) => /^cp3(\d+)$/.test(t) && +t.slice(3) <= 13)
          ? 1
          : abi === "none" && py.some((t) => ["py3", "py313", "cp313"].includes(t))
            ? 0
            : -1;
    let plat = null;
    for (const p of platTag.split(".")) {
      const m = /^macosx_(\d+)_(\d+)_(arm64|universal2)$/.exec(p);
      const key =
        p === "any"
          ? [0, 0, 0]
          : m && compare([+m[1], +m[2]], MACOS) <= 0
            ? [1, +m[1], +m[2]]
            : null;
      if (key && (!plat || compare(key, plat) > 0)) plat = key;
    }
    if (abiRank >= 0 && plat) ranked.push({ w, file, key: [abiRank, ...plat] });
  }
  ranked.sort((a, b) => compare(b.key, a.key));
  if (ranked.length > 1 && compare(ranked[0].key, ranked[1].key) === 0)
    throw Error(`ambiguous wheels: ${ranked[0].file}, ${ranked[1].file}`);
  return ranked[0];
}

export function derive(lock, now = Date.now()) {
  const byName = new Map();
  for (const p of lock.package) {
    // A universal lock can hold one name at several versions; choosing among them is not supported.
    if (byName.has(p.name)) throw Error(`several versions in the lock: ${p.name}`);
    byName.set(p.name, p);
  }
  const seen = new Map();
  const skipped = [];
  const visit = (name) => {
    if (seen.has(name)) return;
    const p = byName.get(name);
    if (!p) throw Error(`not in the lock: ${name}`);
    seen.set(name, p);
    for (const dep of p.dependencies ?? []) {
      if (dep.extra) throw Error(`extras are not supported: ${name} -> ${dep.name}`);
      if (dep.marker && !marker(dep.marker)) skipped.push(`${name} -> ${dep.name}; ${dep.marker}`);
      else visit(dep.name);
    }
  };
  for (const root of ROOTS) visit(root);
  const wheels = [...seen.values()].map((p) => {
    const chosen = pick(p.wheels ?? []);
    if (!chosen) throw Error(`no binary wheel for ${p.name} ${p.version}`);
    const uploaded = Date.parse(chosen.w["upload-time"]);
    if (!(now - uploaded >= QUARANTINE_MS)) throw Error(`inside the quarantine: ${chosen.file}`);
    const [algo, sha256] = chosen.w.hash.split(":");
    if (algo !== "sha256") throw Error(`unexpected hash: ${chosen.w.hash}`);
    return { name: p.name, version: p.version, url: chosen.w.url, size: chosen.w.size, sha256 };
  });
  wheels.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { wheels, skipped };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { wheels, skipped } = derive(parse(readFileSync(process.argv[2], "utf8")));
  for (const s of skipped) console.error(`skipped ${s}`);
  console.log(JSON.stringify(wheels, null, 2));
}
