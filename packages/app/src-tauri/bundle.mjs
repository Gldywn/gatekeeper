import { readFileSync, realpathSync, writeFileSync } from "node:fs";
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
process.stdout.write(process.execPath);
