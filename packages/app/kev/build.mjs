// Assembles the unsigned Kev helper offline from the inputs kev:prepare verified.
// Output: .scratch/kev-build/out/GatekeeperKev.app and its inventory.json.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { crates, licenceFiles, licenceIds, provenance } from "./crates.mjs";
import { BUILD, bundleFiles, INPUTS, inputs, KEV, matches, ROOT, walk } from "./inputs.mjs";
import { derive } from "./lock.mjs";
import { entries } from "./tar.mjs";

const manifest = JSON.parse(readFileSync(join(KEV, "helper.json"), "utf8"));
const WORK = join(BUILD, "work");
const OUT = join(BUILD, "out");
// Private copies of the inputs: the build verifies and reads only these.
const STAGE = join(WORK, "inputs");
const APP = join(OUT, "GatekeeperKev.app");
const CONTENTS = join(APP, "Contents");
const RESOURCES = join(CONTENTS, "Resources");
const FRAMEWORKS = join(CONTENTS, "Frameworks");
const EXECUTABLE = join(CONTENTS, "MacOS/gatekeeper-kev");
const IDENTIFIER = "dev.trygatekeeper.desktop.kev";
const STDLIB = join(RESOURCES, "python/lib/python3.13");
const SITE = join(STDLIB, "site-packages");
const MIN_MACOS = [14, 0];
// 2026-12-11T00:00:00Z, the CPython release date: a fixed time for every bundle entry.
const EPOCH = 1796947200;

// Stdlib parts the helper never uses: the bundled pip wheel, Tk (whose libraries the
// standalone build does not carry), IDLE and the turtle demos, and the build configuration,
// which records the original build machine's paths.
const STDLIB_DROP = ["site-packages", "ensurepip", "idlelib", "tkinter", "turtledemo", "turtle.py"];
const STDLIB_DROP_PATTERN = /^(config-3\.13-darwin|lib-dynload\/_tkinter\..*)$/;
// Torch's protobuf compiler is a general tool that would ship notarized under the app's team.
const TORCH_TOOLS = ["torch/bin/protoc", "torch/bin/protoc-3.13.0.0"];
// Console scripts written by the installer. Torch's shared-memory manager stays: torch checks
// that it exists at import, and the app installs it like every file but the launcher, not
// executable, so nothing can start it.
const SITE_DROP = ["bin", ...TORCH_TOOLS];

const run = (file, args, options = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    // Compiler, linker and Xcode settings in the caller's environment would change the output.
    env: { PATH: "/usr/bin:/bin", HOME: join(WORK, "home"), TMPDIR: join(WORK, "tmp") },
    ...options,
  });

function machO(path) {
  const fd = openSync(path, "r");
  const head = Buffer.alloc(8);
  const n = readSync(fd, head, 0, 8, 0);
  closeSync(fd);
  if (n < 8) return false;
  const magic = head.readUInt32BE(0);
  if ([0xfeedfacf, 0xcffaedfe, 0xfeedface, 0xcefaedfe].includes(magic)) return true;
  // A fat header shares its magic with Java class files, whose next field is a version.
  return (magic === 0xcafebabe || magic === 0xcafebabf) && head.readUInt32BE(4) < 32;
}

const staticArchive = (path) =>
  readFileSync(path).subarray(0, 8).toString("latin1") === "!<arch>\n";

async function verifyInputs() {
  const stage = (list) =>
    Promise.all(
      list.map(async (i) => {
        const copy = join(STAGE, i.file);
        mkdirSync(dirname(copy), { recursive: true });
        if (existsSync(join(INPUTS, i.file))) copyFileSync(join(INPUTS, i.file), copy);
        if (!(await matches(copy, i)))
          throw Error(`${i.file} is missing or does not match its digest; run kev:prepare`);
        return i;
      }),
    );
  const list = await stage(inputs(manifest));
  // The verified wheels' SBOMs name the crate archives and pin their digests.
  const wheels = list.filter((i) => i.file.startsWith("wheels/")).map((i) => join(STAGE, i.file));
  const archives = await stage(crates(wheels));
  const listed = new Set([...list, ...archives].map((i) => i.file));
  walk(INPUTS, (_path, rel, stat) => {
    if (!stat.isDirectory() && !listed.has(rel.split(sep).join("/")))
      throw Error(`unlisted file in the inputs: ${rel}`);
  });
  return { list, archives };
}

function install(list) {
  const python = join(WORK, "python");
  const uv = join(WORK, "uv");
  const wheels = join(WORK, "wheels");
  for (const dir of [python, uv, wheels, join(WORK, "home"), join(WORK, "tmp")])
    mkdirSync(dir, { recursive: true });
  const file = (entry) => list.find((i) => i.url === entry.url).file;
  run("/usr/bin/tar", ["-xzf", join(STAGE, file(manifest.python)), "-C", python]);
  run("/usr/bin/tar", [
    "-xzf",
    join(STAGE, file(manifest.uv)),
    "-C",
    uv,
    "--strip-components",
    "1",
  ]);
  const requirements = [];
  for (const w of manifest.wheels) {
    const input = list.find((i) => i.url === w.url);
    copyFileSync(join(STAGE, input.file), join(wheels, input.file.slice("wheels/".length)));
    requirements.push(`${w.name}==${w.version} --hash=sha256:${w.sha256}`);
  }
  writeFileSync(join(WORK, "requirements.txt"), `${requirements.join("\n")}\n`);
  // uv only copies the listed wheels: no index, network, cache, configuration,
  // resolution, source build or Python download.
  run(
    join(uv, "uv"),
    [
      "pip",
      "install",
      "--offline",
      "--no-config",
      "--no-cache",
      "--no-python-downloads",
      "--no-index",
      "--no-deps",
      "--no-build",
      "--require-hashes",
      "--link-mode",
      "copy",
      "--find-links",
      wheels,
      "--python",
      join(python, "python/bin/python3.13"),
      "--target",
      join(WORK, "site"),
      "-r",
      join(WORK, "requirements.txt"),
    ],
    {
      cwd: WORK,
      env: { PATH: "/usr/bin:/bin", HOME: join(WORK, "home"), TMPDIR: join(WORK, "tmp") },
      stdio: "inherit",
    },
  );
  return join(python, "python");
}

function assemble(python) {
  mkdirSync(join(CONTENTS, "MacOS"), { recursive: true });
  mkdirSync(FRAMEWORKS, { recursive: true });
  const stdlib = join(python, "lib/python3.13");
  cpSync(stdlib, STDLIB, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const rel = relative(stdlib, src).split(sep).join("/");
      return !STDLIB_DROP.includes(rel.split("/")[0]) && !STDLIB_DROP_PATTERN.test(rel);
    },
  });
  cpSync(join(WORK, "site"), SITE, { recursive: true, verbatimSymlinks: true });
  for (const rel of SITE_DROP) rmSync(join(SITE, rel), { recursive: true, force: true });
  // uv's own cache record holds the install time; nothing reads it outside uv.
  for (const name of readdirSync(SITE).filter((n) => n.endsWith(".dist-info")))
    rmSync(join(SITE, name, "uv_cache.json"), { force: true });
  // uv.lock only serves the wheel check below; it is not shipped.
  for (const f of manifest.kev.files.filter((f) => f.path !== "uv.lock")) {
    const dest =
      f.path === "LICENSE" ? join(RESOURCES, "licenses/kev/LICENSE") : join(SITE, f.path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(STAGE, "kev", f.path), dest);
  }
  copyFileSync(join(KEV, "helper.py"), join(RESOURCES, "gatekeeper_kev.py"));

  // Wheels carry build leftovers that nothing loads at run time: static archives for
  // compiling against a package, and run paths on the wheel builder's machine. dyld would
  // search such a path before the bundle, so it is removed and the file signed ad hoc again.
  walk(RESOURCES, (path, _rel, stat) => {
    if (!stat.isFile()) return;
    if (staticArchive(path)) return rmSync(path);
    if (!machO(path)) return;
    const absolute = new Set(
      loadCommands(path).flatMap((s) => s.rpaths.filter((r) => r.startsWith("/"))),
    );
    for (const r of absolute) run("/usr/bin/install_name_tool", ["-delete_rpath", r, path]);
    if (absolute.size) run("/usr/bin/codesign", ["--force", "--sign", "-", path]);
  });
  // Rows for removed files would keep their digests in the bundle, and a console script's
  // digest depends on the build folder through its interpreter line.
  for (const name of readdirSync(SITE).filter((n) => n.endsWith(".dist-info"))) {
    const record = join(SITE, name, "RECORD");
    const rows = readFileSync(record, "utf8").split("\n");
    const file = (row) =>
      row.startsWith('"') ? row.slice(1, row.indexOf('"', 1)) : row.split(",")[0];
    writeFileSync(record, rows.filter((r) => !r || existsSync(join(SITE, file(r)))).join("\n"));
  }

  // The standalone build names its library after its own layout; the launcher finds it
  // through its run path instead. Changing the name invalidates the ad hoc signature that
  // Apple Silicon requires of all code, so it is signed ad hoc again (no identity).
  const libpython = join(FRAMEWORKS, "libpython3.13.dylib");
  copyFileSync(join(python, "lib/libpython3.13.dylib"), libpython);
  run("/usr/bin/install_name_tool", ["-id", "@rpath/libpython3.13.dylib", libpython]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", libpython]);

  run("/usr/bin/xcrun", [
    "--sdk",
    "macosx",
    "clang",
    "-arch",
    "arm64",
    "-mmacosx-version-min=14.0",
    "-O2",
    "-Wall",
    "-Werror",
    `-ffile-prefix-map=${ROOT}=.`,
    "-I",
    join(python, "include/python3.13"),
    join(KEV, "launcher.c"),
    "-L",
    FRAMEWORKS,
    "-lpython3.13",
    "-Wl,-rpath,@executable_path/../Frameworks",
    "-o",
    EXECUTABLE,
  ]);

  writeFileSync(
    join(CONTENTS, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>gatekeeper-kev</string>
  <key>CFBundleIdentifier</key><string>${IDENTIFIER}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Gatekeeper Kev</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`,
  );
}

// The standalone build's metadata names, for each extension module, the libraries it links
// and their licence texts, which only its full archive carries.
function cpythonNotices(python) {
  const archive = join(STAGE, list.find((i) => i.url === manifest.python.notices.url).file);
  const texts = new Map();
  for (const e of entries(archive)) {
    if (e.name !== "python/PYTHON.json" && !e.name.startsWith("python/licenses/")) continue;
    if (e.type !== "file" || e.name.split("/").some((p) => ["", ".", ".."].includes(p)))
      throw Error(`unexpected notice entry: ${e.name}`);
    texts.set(e.name.slice("python/".length), e.data);
  }
  const info = JSON.parse(texts.get("PYTHON.json"));
  const shipped = (name) => {
    const file = `lib/python3.13/lib-dynload/${name}.cpython-313-darwin.so`;
    return !existsSync(join(python, file)) || existsSync(join(RESOURCES, "python", file));
  };
  const copy = (path) => {
    if (!texts.has(path)) throw Error(`missing licence text ${path}`);
    const dest = join(RESOURCES, "licenses/cpython", path.split("/").pop());
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, texts.get(path));
    return relative(RESOURCES, dest);
  };
  // The metadata pairs licences with extension modules, not with each library, so the index
  // keeps that grouping. The check is per module: linked libraries need some licence text.
  const components = [
    {
      name: "CPython (standalone build)",
      version: manifest.python.version,
      license: info.licenses.join(" AND "),
      files: [copy(info.license_path)],
    },
  ];
  for (const [name, variants] of Object.entries(info.build_info.extensions).sort()) {
    if (!shipped(name)) continue;
    for (const v of variants) {
      const linked = (v.links ?? []).filter((l) => !l.system && !l.framework);
      if (linked.length && !v.license_paths?.length)
        throw Error(`${name} links ${linked.map((l) => l.name)} without a licence file`);
      if (!v.license_paths?.length) continue;
      components.push({
        name: `CPython module ${name}`,
        version: manifest.python.version,
        links: linked.map((l) => l.name),
        license: v.licenses?.join(" AND ") ?? null,
        files: v.license_paths.map(copy),
      });
    }
  }
  return components;
}

// CPython's notices for the software it incorporates, from its sources at the release commit.
function sourceNotices() {
  const write = (name, text) => {
    const dest = join(RESOURCES, "licenses/cpython", name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
    return relative(RESOURCES, dest);
  };
  const read = (path) => readFileSync(join(STAGE, "cpython", path), "utf8");
  const rst = read("Doc/license.rst");
  // libpython links mimalloc in; this list carries its licence.
  if (!/^mimalloc\n-+\n\nMIT License::\n\n {3}Copyright /m.test(rst))
    throw Error("Doc/license.rst has no mimalloc licence");
  const list = write("license.rst", rst);
  // The hash modules link HACL*, which that list omits; its sources carry the notice.
  const hacl = /^\/\* (MIT License\n[\s\S]*?)\n \*\//.exec(read("Modules/_hacl/Hacl_Hash_SHA2.h"));
  const text = hacl?.[1].replace(/^ \* ?/gm, "");
  if (!text?.includes("\nCopyright (c) ") || !text.includes("Permission is hereby granted"))
    throw Error("the HACL* sources carry no MIT notice");
  const version = manifest.python.version;
  return [
    { name: "CPython incorporated software", version, files: [list] },
    { name: "mimalloc", version: `CPython ${version}`, license: "MIT", files: [list] },
    {
      name: "HACL*",
      version: `CPython ${version}`,
      license: "MIT",
      files: [write("HACL.txt", `${text}\n`)],
    },
  ];
}

// Each Rust crate's own licence files, never generated from its metadata. A crate whose archive
// ships none gets the files pinned in the manifest from the commit its archive records.
function crateNotices(archives) {
  const missing = [];
  const components = archives.map((c) => {
    const found = [...entries(join(STAGE, c.file))].filter((e) => e.type === "file");
    const picked = new Set(
      licenceFiles(
        found.map((e) => e.name),
        c,
      ),
    );
    const pins = manifest.crateLicenses.filter(
      (l) => l.crate === c.name && l.version === c.version,
    );
    if (picked.size && pins.length)
      throw Error(`${c.name} ${c.version} ships its own licence; unpin it`);
    const write = (name, data) => {
      const dest = join(RESOURCES, "licenses/crates", `${c.name}-${c.version}`, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
      return relative(RESOURCES, dest);
    };
    const files = found
      .filter((e) => picked.has(e.name))
      .map((e) => write(e.name.slice(`${c.name}-${c.version}/`.length), e.data));
    if (pins.length) {
      const { repository, revision } = provenance(found, c);
      for (const pin of pins) {
        if (pin.repository !== repository || pin.revision !== revision)
          throw Error(
            `${c.name} ${c.version}: its licence pin is not from ${repository}@${revision}`,
          );
        const name = pin.path.split("/").pop();
        files.push(
          write(name, readFileSync(join(STAGE, "licenses/crates", `${c.name}-${c.version}`, name))),
        );
        // Upstream may only name its licence: ship the pinned SPDX text of each one it names.
        for (const id of pin.texts ?? []) {
          if (!licenceIds(c.license).has(id))
            throw Error(`${c.name} ${c.version} is not licensed under ${id}`);
          const text = manifest.spdx.files.find((f) => f.id === id);
          if (!text) throw Error(`no pinned SPDX text for ${id}`);
          const dest = join(RESOURCES, "licenses/spdx", `${id}.txt`);
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(join(STAGE, "spdx", text.path), dest);
          files.push(relative(RESOURCES, dest));
        }
      }
    }
    if (!files.length) missing.push(`${c.name} ${c.version}`);
    // A reviewer's note on what upstream leaves out, such as a copyright line it never published.
    const gap = pins.find((p) => p.gap)?.gap;
    const listedBy = c.wheels;
    return {
      name: c.name,
      version: c.version,
      license: c.license,
      files,
      ...(gap && { gap }),
      listedBy,
    };
  });
  if (missing.length) throw Error(`crates with no licence file:\n${missing.join("\n")}`);
  return components;
}

function licenses(python, archives) {
  const components = [
    {
      name: "CPython",
      version: manifest.python.version,
      files: ["python/lib/python3.13/LICENSE.txt"],
    },
    ...cpythonNotices(python),
    ...sourceNotices(),
    ...crateNotices(archives),
    {
      name: "kev",
      version: manifest.kev.revision,
      license: "Apache-2.0",
      files: ["licenses/kev/LICENSE"],
    },
  ];
  for (const name of readdirSync(SITE).sort()) {
    if (!name.endsWith(".dist-info")) continue;
    const info = join(SITE, name);
    const meta = readFileSync(join(info, "METADATA"), "utf8").split(/\r?\n\r?\n/)[0];
    const field = (key) => meta.match(new RegExp(`^${key}: (.*)$`, "m"))?.[1];
    const files = [];
    walk(info, (path, _rel, stat) => {
      if (stat.isFile() && /licen[cs]e|copying|notice|authors/i.test(relative(info, path)))
        files.push(relative(RESOURCES, path));
    });
    // A wheel that ships no licence text gets its project's, pinned in the manifest.
    const pinned = manifest.licenses.find((l) => l.distribution === field("Name"));
    if (pinned && files.length) throw Error(`${name} ships its own licence; unpin it`);
    if (pinned) {
      const dest = join(RESOURCES, "licenses", pinned.distribution, "LICENSE");
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(STAGE, "licenses", pinned.distribution, "LICENSE"), dest);
      files.push(relative(RESOURCES, dest));
    }
    if (!files.length) throw Error(`no licence file in ${name}`);
    components.push({
      name: field("Name"),
      version: field("Version"),
      license:
        field("License-Expression") ??
        field("License")?.slice(0, 200) ??
        meta.match(/^Classifier: (License :: .*)$/m)?.[1] ??
        null,
      files,
    });
  }
  mkdirSync(join(RESOURCES, "licenses"), { recursive: true });
  writeFileSync(join(RESOURCES, "licenses/index.json"), `${JSON.stringify(components, null, 2)}\n`);
}

const resolvePath = (path, base) => (path.startsWith("/") ? path : resolve(base, path));

// Reads every architecture's header and load commands of one Mach-O file.
function loadCommands(path) {
  const slices = [];
  let slice;
  let cmd;
  for (const line of run("/usr/bin/otool", ["-arch", "all", "-hlv", path]).split("\n")) {
    const t = line.trim();
    const arch = /\(architecture (\w+)\):$/.exec(t);
    if (arch || (!slice && t.startsWith("Mach header"))) {
      slice = { arch: arch?.[1] ?? "native", deps: [], rpaths: [], minos: null };
      slices.push(slice);
    }
    if (!slice) continue;
    const header = /^MH_MAGIC(?:_64)?\s+(\S+)\s+\S+\s+\S+\s+(\w+)/.exec(t);
    if (header) {
      slice.cpu = header[1];
      slice.type = header[2];
    }
    if (t.startsWith("cmd ")) cmd = t.slice(4);
    const name = /^(?:name|path) (.+) \(offset \d+\)$/.exec(t);
    if (name && /^LC_(LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD|LOAD_UPWARD)_DYLIB$/.test(cmd))
      slice.deps.push(name[1]);
    if (name && cmd === "LC_RPATH") slice.rpaths.push(name[1]);
    if (name && cmd === "LC_ID_DYLIB") slice.id = name[1];
    // LC_BUILD_VERSION also lists linker tool versions; only minos is the minimum system.
    const min = /^(minos|version) (\d+)\.(\d+)/.exec(t);
    if (
      (min?.[1] === "minos" && cmd === "LC_BUILD_VERSION") ||
      (min?.[1] === "version" && cmd === "LC_VERSION_MIN_MACOSX")
    )
      slice.minos = [+min[2], +min[3]];
  }
  return slices;
}

function check() {
  const errors = [];
  const app = realpathSync(APP);
  const inside = (p) => p === app || p.startsWith(app + sep);
  const executable = join(app, "Contents/MacOS/gatekeeper-kev");
  const code = [];
  walk(app, (path, rel, stat) => {
    // The app's installer writes only the regular files its manifest pins.
    if (!stat.isFile() && !stat.isDirectory()) errors.push(`not a regular file: ${rel}`);
    if (!stat.isFile()) return;
    const bytes = readFileSync(path);
    if (bytes.includes(ROOT)) errors.push(`build path in ${rel}`);
    if (staticArchive(path)) errors.push(`static library: ${rel}`);
    if (machO(path)) code.push(path);
  });
  const report = [];
  for (const path of code) {
    const rel = relative(app, path);
    const slices = loadCommands(path);
    for (const s of slices) {
      if (!s.minos || s.minos[0] * 100 + s.minos[1] > MIN_MACOS[0] * 100 + MIN_MACOS[1])
        errors.push(`${rel} (${s.arch}) needs macOS ${s.minos?.join(".") ?? "unknown"}`);
      const loader = dirname(path);
      const expand = (p) =>
        p.replace(/^@loader_path/, loader).replace(/^@executable_path/, dirname(executable));
      // dyld takes the first search path where a library exists, so every one must stay inside.
      for (const r of s.rpaths)
        if (!/^@(loader|executable)_path(\/|$)/.test(r) || !inside(resolve(expand(r))))
          errors.push(`run path outside the bundle in ${rel}: ${r}`);
      const rpaths = [...s.rpaths, "@executable_path/../Frameworks"].map(expand);
      for (const dep of s.deps) {
        if (dep.startsWith("/") && /^\/(usr\/lib|System\/Library)\//.test(resolve(dep))) continue;
        const candidates = dep.startsWith("@rpath/")
          ? rpaths.map((r) => join(r, dep.slice(7)))
          : dep.startsWith("@")
            ? [expand(dep)]
            : [];
        // A name such as @rpath/../../x leaves the bundle from an inside run path.
        if (candidates.some((c) => !inside(resolvePath(c, loader))))
          errors.push(`${rel} (${s.arch}) may load ${dep} from outside the bundle`);
        const found = candidates
          .map((c) => resolvePath(c, loader))
          .find((c) => {
            try {
              return inside(realpathSync(c));
            } catch {
              return false;
            }
          });
        if (!found) errors.push(`${rel} (${s.arch}) depends on ${dep} outside the bundle`);
      }
    }
    report.push({
      path: rel,
      slices: slices.map((s) => ({ arch: s.arch, type: s.type, minos: s.minos?.join(".") })),
    });
  }
  // sign.sh signs exactly the reviewed list, so a wheel that brings new code stops here first.
  const listed = report.map((r) => r.path.slice("Contents/".length)).sort();
  if (JSON.stringify(listed) !== JSON.stringify(manifest.code))
    errors.push(`Mach-O files differ from helper.json's code list:\n${listed.join("\n")}`);
  if (errors.length) throw Error(`bundle check failed:\n${errors.join("\n")}`);
  return report;
}

function normalize() {
  const entries = [];
  walk(APP, (path, _rel, stat) => entries.push([path, stat]));
  for (const [path, stat] of entries.reverse()) {
    chmodSync(path, stat.isDirectory() || path === EXECUTABLE ? 0o755 : 0o644);
    lutimesSync(path, EPOCH, EPOCH);
  }
  lutimesSync(APP, EPOCH, EPOCH);
}

// The inventory the app's installer pins, with the toolchain that makes it reproducible.
// Only the executable is installed executable.
function inventory(code) {
  const files = bundleFiles(APP);
  const bytes = files.reduce((n, e) => n + e.size, 0);
  const text = `${JSON.stringify(
    {
      bundle: "GatekeeperKev.app",
      identifier: IDENTIFIER,
      // Same inputs give the same files only with the same Apple tools, which come from here.
      toolchain: {
        macos: run("/usr/bin/sw_vers", ["-productVersion"]).trim(),
        sdk: run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-version"]).trim(),
        clang: run("/usr/bin/xcrun", ["clang", "--version"]).split("\n")[0],
      },
      executable: "GatekeeperKev.app/Contents/MacOS/gatekeeper-kev",
      bytes,
      code,
      files,
    },
    null,
    1,
  )}\n`;
  writeFileSync(join(OUT, "inventory.json"), text);
  return { text, files: files.length, bytes };
}

process.umask(0o022);
rmSync(WORK, { recursive: true, force: true });
rmSync(OUT, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });
const { list, archives } = await verifyInputs();
// The wheels must be exactly what Kev's pinned lock gives as of the recorded review date.
const lock = parseToml(readFileSync(join(STAGE, "kev/uv.lock"), "utf8"));
const { wheels } = derive(lock, Date.parse(manifest.kev.wheelsDerivedAt));
if (JSON.stringify(wheels) !== JSON.stringify(manifest.wheels))
  throw Error("helper.json's wheels differ from what Kev's uv.lock gives; run lock.mjs");
const python = install(list);
assemble(python);
licenses(python, archives);
normalize();
const code = check();
const { text, files, bytes } = inventory(code);
rmSync(WORK, { recursive: true, force: true });
const sum = createHash("sha256").update(text).digest("hex");
console.log(`${APP}\n${files} files, ${bytes} bytes, ${code.length} Mach-O files`);
console.log(`inventory sha256 ${sum}`);
