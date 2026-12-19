import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inputs, KEV } from "./inputs.mjs";
import { derive, marker, pick } from "./lock.mjs";
import { entries } from "./tar.mjs";

const manifest = JSON.parse(readFileSync(join(KEV, "helper.json"), "utf8"));
const models = JSON.parse(readFileSync(join(KEV, "models.json"), "utf8"));
const wheel = (file) => ({ url: `https://files.pythonhosted.org/packages/aa/${file}` });

describe("helper manifest", () => {
  it("lists every input once, pinned and from the approved hosts", () => {
    const list = inputs(manifest);
    expect(list).toHaveLength(
      3 + manifest.kev.files.length + manifest.wheels.length + manifest.licenses.length,
    );
    const hosts = new Set(list.map((i) => new URL(i.url).hostname));
    expect([...hosts].sort()).toEqual(["api.github.com", "files.pythonhosted.org", "github.com"]);
    for (const f of manifest.kev.files) expect(f.url).toContain(`?ref=${manifest.kev.revision}`);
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
    const dir = mkdtempSync(join(tmpdir(), "kev-tar-"));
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
