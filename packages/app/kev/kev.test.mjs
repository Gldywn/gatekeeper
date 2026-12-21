import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { checkPin, licenceFiles, licenceIds, provenance, sbomCrates } from "./crates.mjs";
import { inputs, KEV } from "./inputs.mjs";
import { derive, marker, pick } from "./lock.mjs";
import { entries } from "./tar.mjs";

const manifest = JSON.parse(readFileSync(join(KEV, "helper.json"), "utf8"));
const models = JSON.parse(readFileSync(join(KEV, "models.json"), "utf8"));
const folders = [];
const temporary = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true });
});
const wheel = (file) => ({ url: `https://files.pythonhosted.org/packages/aa/${file}` });

describe("helper manifest", () => {
  it("lists every input once, pinned and from the approved hosts", () => {
    const list = inputs(manifest);
    expect(list).toHaveLength(
      3 +
        manifest.python.sources.files.length +
        manifest.spdx.files.length +
        manifest.kev.files.length +
        manifest.wheels.length +
        manifest.licenses.length +
        manifest.crateLicenses.length,
    );
    const hosts = new Set(list.map((i) => new URL(i.url).hostname));
    expect([...hosts].sort()).toEqual(["api.github.com", "files.pythonhosted.org", "github.com"]);
    for (const f of manifest.kev.files) expect(f.url).toContain(`?ref=${manifest.kev.revision}`);
    const { repository, revision, files } = manifest.python.sources;
    for (const f of files)
      expect(f.url).toBe(
        `https://api.github.com/repos/${repository}/contents/${f.path}?ref=${revision}`,
      );
    for (const l of manifest.crateLicenses)
      expect(l.url).toBe(
        `https://api.github.com/repos/${l.repository}/contents/${l.path}?ref=${l.revision}`,
      );
    const spdx = manifest.spdx;
    for (const f of spdx.files) {
      expect(f.path).toBe(`text/${f.id}.txt`);
      expect(f.url).toBe(
        `https://api.github.com/repos/${spdx.repository}/contents/${f.path}?ref=${spdx.revision}`,
      );
    }
  });

  it("names SPDX licences only from the expression, never its operators", () => {
    expect([...licenceIds("(MIT OR Apache-2.0) AND Unicode-3.0")]).toEqual([
      "MIT",
      "Apache-2.0",
      "Unicode-3.0",
    ]);
    expect(licenceIds("Apache-2.0 WITH LLVM-exception OR MIT").has("MIT")).toBe(true);
    expect(licenceIds("MIT-0").has("MIT")).toBe(false);
  });

  it("refuses an entry that could escape the input folder or skip its digest", () => {
    const bad = (patch) => () =>
      inputs({
        ...manifest,
        kev: { ...manifest.kev, files: [{ ...manifest.kev.files[0], ...patch }] },
      });
    expect(bad({ path: "../x" })).toThrow("unsafe input path");
    expect(bad({ sha256: "" })).toThrow("malformed");
    expect(bad({ url: "http://api.github.com/x" })).toThrow("not HTTPS");
  });

  it("freezes the nine model files with full revisions", () => {
    expect(models.files).toHaveLength(9);
    for (const f of models.files) {
      expect(f.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.url).toBe(`https://huggingface.co/${f.repository}/resolve/${f.revision}/${f.path}`);
    }
    expect(models.files.reduce((n, f) => n + f.size, 0)).toBe(9467906416);
  });
});

describe("published helper", () => {
  const base = "https://github.com/Gldywn/gatekeeper/releases/download/";
  const hex = (value, length) => new RegExp(`^[0-9a-f]{${length}}$`).test(value);
  // The app takes whatever this file names, so the file itself may only name a release of ours.
  const publishable = (release) =>
    release === null ||
    (Object.keys(release).sort().join() === "bytes,cdhash,sha256,size,url" &&
      new URL(release.url).href === release.url &&
      release.url.startsWith(base) &&
      /^[\w.-]+\/GatekeeperKev\.zip$/.test(release.url.slice(base.length)) &&
      hex(release.sha256, 64) &&
      hex(release.cdhash, 40) &&
      [release.size, release.bytes].every((n) => Number.isSafeInteger(n) && n > 0));

  it("is absent, or fully pinned to a release of this project", () => {
    expect(publishable(JSON.parse(readFileSync(join(KEV, "release.json"), "utf8")))).toBe(true);
  });

  it("is refused from anywhere else or with a partial pin", () => {
    const good = {
      url: `${base}v2.0.0/GatekeeperKev.zip`,
      size: 1,
      sha256: "a".repeat(64),
      cdhash: "b".repeat(40),
      bytes: 2,
    };
    expect(publishable(good)).toBe(true);
    for (const url of [
      "https://example.com/GatekeeperKev.zip",
      "http://github.com/Gldywn/gatekeeper/releases/download/v2.0.0/GatekeeperKev.zip",
      "https://github.com/other/gatekeeper/releases/download/v2.0.0/GatekeeperKev.zip",
      `${base}v2.0.0/../../../../../other/GatekeeperKev.zip`,
      `${base}v2.0.0/Other.zip`,
    ])
      expect(publishable({ ...good, url })).toBe(false);
    for (const pin of [{ sha256: "" }, { cdhash: "a".repeat(64) }, { size: 0 }, { bytes: "2" }])
      expect(publishable({ ...good, ...pin })).toBe(false);
    const { cdhash: _, ...partial } = good;
    expect(publishable(partial)).toBe(false);
  });
});

describe("wheel derivation", () => {
  it("evaluates the lock's markers for CPython 3.13 on Apple Silicon", () => {
    expect(marker("platform_machine == 'arm64' and sys_platform == 'darwin'")).toBe(true);
    expect(marker("python_full_version < '3.13'")).toBe(false);
    expect(marker("sys_platform == 'emscripten' or sys_platform == 'win32'")).toBe(false);
    expect(marker("extra == 'serve'")).toBe(false);
    expect(() => marker("(sys_platform == 'darwin')")).toThrow("unsupported marker");
  });

  it("picks the wheel macOS 14 would install, never a newer platform or free-threaded build", () => {
    const chosen = pick([
      wheel("mlx-0.32.2-cp313-cp313-macosx_15_0_arm64.whl"),
      wheel("mlx-0.32.2-cp313-cp313-macosx_14_0_arm64.whl"),
      wheel("mlx-0.32.2-cp313-cp313t-macosx_14_0_arm64.whl"),
      wheel("mlx-0.32.2-cp312-cp312-macosx_14_0_arm64.whl"),
      wheel("mlx-0.32.2-cp313-cp313-manylinux_2_35_aarch64.whl"),
    ]);
    expect(chosen.file).toBe("mlx-0.32.2-cp313-cp313-macosx_14_0_arm64.whl");
    expect(pick([wheel("x-1-cp39-abi3-macosx_10_9_universal2.whl")]).file).toContain("abi3");
    expect(pick([wheel("x-1-cp314-abi3-macosx_11_0_arm64.whl")])).toBeUndefined();
    expect(pick([wheel("x-1-cp313-cp313-macosx_26_0_arm64.whl")])).toBeUndefined();
  });

  it("refuses a lock that holds one package at two versions", () => {
    const pkg = (version) => ({ name: "numpy", version, dependencies: [] });
    expect(() => derive({ package: [pkg("1.0"), pkg("2.0")] })).toThrow("several versions");
  });
});

describe("tar reader", () => {
  it("reads files, long names and links from a .tar.zst", () => {
    const dir = temporary("kev-tar-");
    const long = `python/licenses/${"x".repeat(120)}.txt`;
    mkdirSync(join(dir, "src/python/licenses"), { recursive: true });
    writeFileSync(join(dir, "src", long), "notice");
    symlinkSync("elsewhere", join(dir, "src/python/link"));
    execFileSync("tar", ["-cf", join(dir, "a.tar"), "-C", join(dir, "src"), "python"]);
    writeFileSync(join(dir, "a.tar.zst"), zstdCompressSync(readFileSync(join(dir, "a.tar"))));
    const found = Object.fromEntries(
      [...entries(join(dir, "a.tar.zst"))].map((e) => [e.name.replace(/\/$/, ""), e]),
    );
    expect(found[long].type).toBe("file");
    expect(found[long].data.toString()).toBe("notice");
    expect(found["python/link"].type).toBe("link");
    expect(found["python/licenses"].type).toBe("dir");
  });
});

describe("crate notices", () => {
  const digest = "a".repeat(64);
  const registry = (name, version) => ({
    name,
    version,
    "bom-ref": `registry+https://github.com/rust-lang/crates.io-index#${name}@${version}`,
    purl: `pkg:cargo/${name}@${version}`,
    hashes: [{ alg: "SHA-256", content: digest }],
    licenses: [{ expression: "MIT OR Apache-2.0" }],
  });

  it("pins registry crates by their SBOM digest and skips the project's own path crates", () => {
    const own = {
      name: "own",
      version: "1.0.0",
      purl: "pkg:cargo/own@1.0.0?download_url=file:///x",
    };
    const [crate, ...rest] = sbomCrates(
      { components: [registry("serde", "1.0.228"), own] },
      "w.whl",
    );
    expect(rest).toHaveLength(0);
    expect(crate).toMatchObject({
      sha256: digest,
      file: "crates/serde-1.0.228.crate",
      url: "https://static.crates.io/crates/serde/serde-1.0.228.crate",
      license: "MIT OR Apache-2.0",
    });
  });

  it("refuses a crate it cannot pin or name safely", () => {
    const git = { ...registry("x", "1.0.0"), "bom-ref": "git+https://example.com/x#x@1.0.0" };
    const sbom = (c) => () => sbomCrates({ components: [c] }, "w.whl");
    expect(sbom(git)).toThrow("no registry digest");
    expect(sbom({ ...registry("x", "1.0.0"), hashes: [] })).toThrow("no registry digest");
    expect(sbom(registry("../x", "1.0.0"))).toThrow("no registry digest");
  });

  it("takes the licence files at the top of the archive and in its LICENSES folder", () => {
    const names = [
      "serde-1.0.0/LICENSE-MIT",
      "serde-1.0.0/LICENSE-APACHE",
      "serde-1.0.0/COPYING",
      "serde-1.0.0/NOTICE.md",
      "serde-1.0.0/UNLICENSE",
      "serde-1.0.0/AUTHORS",
      "serde-1.0.0/LICENSES/MIT.txt",
      "serde-1.0.0/README.md",
      "serde-1.0.0/src/license.rs",
      "serde-1.0.0/../LICENSE",
      "other-1.0.0/LICENSE",
    ];
    expect(licenceFiles(names, { name: "serde", version: "1.0.0" })).toEqual(names.slice(0, 7));
  });

  it("reads a crate archive, which is a .tar.gz", () => {
    const dir = temporary("kev-crate-");
    mkdirSync(join(dir, "src/serde-1.0.0"), { recursive: true });
    writeFileSync(join(dir, "src/serde-1.0.0/LICENSE-MIT"), "mit");
    execFileSync("tar", ["-cf", join(dir, "a.tar"), "-C", join(dir, "src"), "serde-1.0.0"]);
    writeFileSync(join(dir, "a.crate"), gzipSync(readFileSync(join(dir, "a.tar"))));
    // macOS tar may add AppleDouble entries for extended attributes.
    const file = [...entries(join(dir, "a.crate"))].find(
      (e) => e.name === "serde-1.0.0/LICENSE-MIT",
    );
    expect(file?.data.toString()).toBe("mit");
  });

  it("reads the repository and commit a crate archive records, and nothing else", () => {
    const crate = { name: "block2", version: "0.6.2" };
    const file = (name, text) => ({ name: `block2-0.6.2/${name}`, data: Buffer.from(text) });
    const vcs = file(".cargo_vcs_info.json", JSON.stringify({ git: { sha1: "b".repeat(40) } }));
    const toml = (url) => file("Cargo.toml", `[package]\nname = "block2"\nrepository = "${url}"\n`);
    expect(provenance([vcs, toml("https://github.com/madsmtm/objc2")], crate)).toEqual({
      folder: "",
      repository: "madsmtm/objc2",
      revision: "b".repeat(40),
    });
    expect(provenance([vcs, toml("https://github.com/o/r.git")], crate).repository).toBe("o/r");
    expect(() => provenance([toml("https://github.com/o/r")], crate)).toThrow("no GitHub");
    expect(() => provenance([vcs, toml("https://example.com/o/r")], crate)).toThrow("no GitHub");
  });

  it("accepts a pinned licence only from the recorded commit, above the crate's folder", () => {
    const crate = { name: "block2", version: "0.6.2" };
    const origin = { repository: "o/r", revision: "b".repeat(40), folder: "crates/block2" };
    const pin = (path, more) => ({ repository: "o/r", revision: "b".repeat(40), path, ...more });
    expect(checkPin(pin("LICENSE.md"), origin, crate)).toBe("LICENSE.md");
    expect(checkPin(pin("crates/LICENSE-MIT"), origin, crate)).toBe("LICENSE-MIT");
    expect(checkPin(pin("crates/block2/COPYING"), origin, crate)).toBe("COPYING");
    expect(() => checkPin(pin("crates/objc2/LICENSE"), origin, crate)).toThrow("not a licence");
    expect(() => checkPin(pin("crates/block2x/LICENSE"), origin, crate)).toThrow("not a licence");
    expect(() => checkPin(pin("README.md"), origin, crate)).toThrow("not a licence");
    expect(() => checkPin(pin("LICENSE", { revision: "c".repeat(40) }), origin, crate)).toThrow(
      "not from",
    );
  });
});
