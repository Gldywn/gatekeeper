import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";

if (process.versions.node.split(".")[0] !== "24") throw Error("Node 24 required");
const server = resolve("../../server");
const plugin = createRequire(resolve("../../plugin/package.json"));
const require = createRequire(resolve(server, "package.json"));
const sqlite = realpathSync(require.resolve("better-sqlite3"));
const pkg = readFileSync(resolve(server, "package.json"), "utf8");
const { version } = JSON.parse(pkg);

const bundle = (proof) =>
  build({
    logLevel: "silent",
    configFile: false,
    publicDir: false,
    define: {
      __MODEL_PROOF__: JSON.stringify(proof),
      __PG_WASM__: JSON.stringify(
        readFileSync(plugin.resolve("libpg-query/wasm/libpg-query.wasm"), "base64"),
      ),
    },
    resolve: { alias: { "libpg-query": plugin.resolve("libpg-query/wasm/index.js") } },
    ssr: { noExternal: true },
    plugins: [
      {
        name: "app-service-build",
        transform(source, id) {
          if (id !== resolve(server, "src/version.ts")) return;
          return source
            .replace(
              'readFileSync(new URL("../package.json", import.meta.url), "utf8")',
              JSON.stringify(pkg),
            )
            .replace(
              'readOrNull(new URL("./build.json", import.meta.url))',
              JSON.stringify(JSON.stringify({ version, dev: {} })),
            );
        },
      },
    ],
    build: {
      ssr: resolve(server, "app-only/child.ts"),
      target: "node24",
      outDir: "target/native",
      emptyOutDir: false,
      rollupOptions: {
        external: ["better-sqlite3"],
        output: {
          // The CommonJS loader bundled by libpg-query resolves __dirname even
          // when it receives precompiled WASM. The service runs as ESM on Node 24.
          intro: "const __dirname = import.meta.dirname;",
          entryFileNames: proof ? "test-service.mjs" : "service.mjs",
          inlineDynamicImports: true,
          paths: { "better-sqlite3": pathToFileURL(sqlite).href },
        },
      },
    },
  });
await bundle(false);
await bundle(true);
for (const name of ["codex", "claude-code", "opencode"]) {
  const module = await import(pathToFileURL(plugin.resolve(`@thesvg/icons/${name}`)).href);
  writeFileSync(
    `target/native/${name}.svg`,
    module.svg.replace(/ style="[^"]*"/g, "").replace("<svg ", '<svg width="64" height="64" '),
  );
}
// The debug proof embeds the ZIP and its manifest together. It has no remote fixture URL.
if (process.env.PROFILE === "debug") {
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
process.stdout.write(process.execPath);
