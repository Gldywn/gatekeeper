import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";

const node = readFileSync("service-node-version", "utf8").trim();
if (process.versions.node !== node || process.arch !== "arm64")
  throw Error(`Node ${node} arm64 required`);
const server = resolve("../../server");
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

// Keep the workspace's Node 24 binding intact for server tests.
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
          if (id === resolve(server, "src/version.ts"))
            return `export const SERVER_IDENTITY = ${JSON.stringify({ version })};`;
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
      assets: { "libpg-query.wasm": sql.resolve("libpg-query/wasm/libpg-query.wasm") },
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
// The debug proof embeds the ZIP and its manifest together. It has no remote fixture URL.
if (debug) {
  const cwd = process.env.OUT_DIR;
  const bundle = "Fixture.app";
  const contents = `${bundle}/Contents`;
  const binary = `${contents}/MacOS/fixture`;
  const plist = `${contents}/Info.plist`;
  mkdirSync(resolve(cwd, contents, "MacOS"), { recursive: true });
  writeFileSync(
    resolve(cwd, plist),
    `<plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>fixture</string>
    <key>CFBundleIdentifier</key><string>dev.trygatekeeper.fixture</string>
    <key>CFBundlePackageType</key><string>APPL</string>
  </dict></plist>`,
  );
  execFileSync("xcrun", ["clang", resolve("installer-fixture.c"), "-o", binary], { cwd });
  execFileSync("/usr/bin/codesign", ["--force", "-s", "-", "--timestamp=none", bundle], { cwd });
  const members = [binary, plist, `${contents}/_CodeSignature/CodeResources`];
  const archive = execFileSync("/usr/bin/zip", ["-qDX", "-", ...members], { cwd });
  const pin = (name, data) => [name, data.length, createHash("sha256").update(data).digest("hex")];
  const files = members.map((name) => pin(name, readFileSync(resolve(cwd, name))));
  writeFileSync(resolve(cwd, "fixture.zip"), archive);
  writeFileSync(resolve(cwd, "fixture.json"), JSON.stringify([pin("fixture.zip", archive), files]));
}
