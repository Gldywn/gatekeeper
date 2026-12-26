import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";

const node = readFileSync("service-node-version", "utf8").trim();
if (process.versions.node !== node || process.arch !== "arm64")
  throw Error(`Node ${node} arm64 required`);
const sql = createRequire(resolve("../../sql/package.json"));
const ui = createRequire(resolve("../../ui/package.json"));
const service = resolve("../../service");
const require = createRequire(resolve(service, "package.json"));
const version = process.env.CARGO_PKG_VERSION;
if (!version) throw Error("Missing Cargo version");
const native = "target/native";
const out = process.env.OUT_DIR;
mkdirSync(`${native}/MacOS`, { recursive: true });
mkdirSync(`${native}/Frameworks`, { recursive: true });

// Keep the workspace's Node 24 binding intact for service tests.
const sqlite = dirname(require.resolve("better-sqlite3/package.json"));
// Tauri watches the generated sidecars, so even a second cargo test reruns this build.
const debug = process.env.PROFILE === "debug";
const lock = createHash("sha256").update(readFileSync("../../../pnpm-lock.yaml")).digest("hex");
const cwd = resolve(out, debug ? `sqlite-${node}-${lock}` : "sqlite");
const binding = resolve(cwd, "build/Release/better_sqlite3.node");
if (!debug || !existsSync(binding)) {
  for (const part of ["package.json", "binding.gyp", "deps", "src"]) {
    cpSync(resolve(sqlite, part), resolve(cwd, part), { recursive: true });
  }
  const gyp = createRequire(import.meta.url).resolve("node-gyp/bin/node-gyp.js");
  execFileSync(
    process.execPath,
    [gyp, "rebuild", `--nodedir=${dirname(dirname(process.execPath))}`],
    {
      cwd,
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` },
      stdio: "inherit",
    },
  );
}
const addon = `${native}/Frameworks/better_sqlite3.node`;
copyFileSync(binding, addon);
execFileSync("/usr/bin/codesign", ["--force", "-s", "-", addon]);

// The adapter Ask uses to speak to the person's own Claude, sealed in the service as one script.
async function adapter() {
  const { output } = await build({
    logLevel: "silent",
    configFile: false,
    publicDir: false,
    ssr: { noExternal: true },
    build: {
      ssr: resolve(service, "src/ask/claude-adapter.mjs"),
      target: "node26",
      outDir: out,
      emptyOutDir: false,
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "claude-adapter.cjs",
          inlineDynamicImports: true,
          dynamicImportInCjs: false,
        },
      },
    },
  });
  // Nothing outside the executable can be loaded.
  const [{ imports, dynamicImports }] = output;
  const outside = [...imports, ...dynamicImports].filter((name) => !isBuiltin(name));
  if (output.length !== 1 || outside.length) throw Error(`Adapter needs ${outside.join(", ")}`);
}
await adapter();

async function bundle(proof) {
  const name = proof ? "test-service" : "gatekeeper-service";
  await build({
    logLevel: "silent",
    configFile: false,
    publicDir: false,
    define: {
      __MODEL_PROOF__: JSON.stringify(proof),
    },
    resolve: {
      alias: {
        "libpg-query": sql.resolve("libpg-query/wasm/index.js"),
        "./libpg-query.js": resolve("pg-module.mjs"),
        "pg-factory": sql.resolve("libpg-query/wasm/libpg-query.js"),
        bindings: resolve("sqlite.cjs"),
      },
    },
    ssr: { noExternal: true },
    plugins: [
      {
        name: "app-service-build",
        load(id) {
          if (id === resolve(service, "src/version.ts"))
            return `export const SERVER_IDENTITY = ${JSON.stringify({ version })};`;
          if (id === resolve(service, "src/ask/adapter.ts"))
            return `export const ROLE = "claude-adapter";
export const adapter = [process.execPath, ROLE];`;
        },
      },
    ],
    build: {
      ssr: proof ? resolve("proof-service.mjs") : resolve(service, "src/child.ts"),
      target: "node26",
      commonjsOptions: { include: [/node_modules/, /sqlite\.cjs$/] },
      outDir: out,
      emptyOutDir: false,
      rollupOptions: {
        output: {
          // The Emscripten loader reads __dirname even with a supplied grammar.
          intro: "const __dirname = import.meta.dirname;",
          entryFileNames: `${name}.mjs`,
          inlineDynamicImports: true,
        },
      },
    },
  });
  const output = `${native}/MacOS/${name}-${process.env.TARGET}`;
  const config = resolve(out, `${name}.json`);
  writeFileSync(
    config,
    JSON.stringify({
      main: relative(".", resolve(out, `${name}.mjs`)),
      mainFormat: "module",
      useCodeCache: true,
      assets: {
        "libpg-query.wasm": sql.resolve("libpg-query/wasm/libpg-query.wasm"),
        "claude-adapter.cjs": resolve(out, "claude-adapter.cjs"),
      },
      execArgv: ["--disable-sigusr1"],
      execArgvExtension: "none",
      disableExperimentalSEAWarning: true,
      output,
    }),
  );
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });
  // Library validation requires a common Team ID, which ad hoc signatures lack.
  execFileSync("/usr/bin/codesign", ["--force", "-s", "-", output]);
}
await bundle(false);
if (debug) await bundle(true);
for (const name of ["codex", "claude-code", "opencode"]) {
  const module = await import(pathToFileURL(ui.resolve(`@thesvg/icons/${name}`)).href);
  writeFileSync(
    `target/native/${name}.svg`,
    module.svg.replace(/ style="[^"]*"/g, "").replace("<svg ", '<svg width="64" height="64" '),
  );
}
// The folder tests install from, laid out like the one kev:proof prepares.
if (debug) {
  const cwd = resolve(out, "kev-build");
  const folder = resolve(out, "kev");
  const bundle = "GatekeeperKev.app";
  const contents = `${bundle}/Contents`;
  const binary = `${contents}/MacOS/gatekeeper-kev`;
  mkdirSync(resolve(cwd, contents, "MacOS"), { recursive: true });
  mkdirSync(folder, { recursive: true });
  const plist = Buffer.from(`<plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>gatekeeper-kev</string>
    <key>CFBundleIdentifier</key><string>dev.trygatekeeper.fixture</string>
    <key>CFBundlePackageType</key><string>APPL</string>
  </dict></plist>`);
  writeFileSync(resolve(cwd, contents, "Info.plist"), plist);
  execFileSync("xcrun", ["clang", resolve("kev-fixture.c"), "-o", binary], { cwd });
  execFileSync("/usr/bin/codesign", ["--force", "-s", "-", "--timestamp=none", bundle], { cwd });
  const info = spawnSync("/usr/bin/codesign", ["-dvvv", bundle], { cwd, encoding: "utf8" });
  const cdhash = info.stderr.match(/^CDHash=(.+)$/m)[1];
  const archive = execFileSync("/usr/bin/zip", ["-qrDX", "-", bundle], { cwd });
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  const pin = { size: archive.length, sha256: digest(archive), cdhash, bytes: 1 << 20 };
  writeFileSync(resolve(folder, "GatekeeperKev.zip"), archive);
  writeFileSync(resolve(folder, "pin.json"), JSON.stringify(pin));
  const files = ["config.json", "head.pt"].map((path) => {
    writeFileSync(resolve(folder, path), "abc");
    return { path, url: "", size: 3, sha256: digest("abc") };
  });
  writeFileSync(resolve(folder, "models.json"), JSON.stringify({ files }));
}
