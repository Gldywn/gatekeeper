// @ts-check
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, passthroughImageService } from "astro/config";

// The design tokens come from the @gatekeeper/shared workspace package, whose files sit
// outside landing/; allow Vite's dev server to read the repo root so the symlink resolves.
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const sql = createRequire(new URL("../packages/sql/package.json", import.meta.url));
const demoParser = fileURLToPath(new URL("./src/pg-module.ts", import.meta.url));
const wasm = fileURLToPath(new URL("../packages/sql/src/pg/wasm.ts", import.meta.url));
const parser = sql.resolve("libpg-query");
const parserModule = sql.resolve("libpg-query/wasm/index.js");

export default defineConfig({
  // Canonical origin for absolute URLs (sitemap, SEO). Served at the domain root
  // on Vercel, so no `base` subpath is needed.
  site: "https://www.trygatekeeper.dev",
  // No build-time image optimization: assets are hand-tuned, so skip the native
  // sharp pipeline (the workspace leaves sharp out, see overrides in pnpm-workspace.yaml).
  image: { service: passthroughImageService() },
  // Off so the dev server shows what ships.
  devToolbar: { enabled: false },
  vite: {
    // Only the site builder needs the grammar. The demo replays its output for the fixed SQL.
    optimizeDeps: { exclude: ["libpg-query"] },
    plugins: [
      {
        name: "demo-sql",
        enforce: "pre",
        async resolveId(id, importer, options) {
          if (!importer || id.startsWith("\0")) return;
          const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
          // Vite adds a version query to dependency URLs in development.
          const file = resolved?.id.split(/[?#]/, 1)[0];
          if (file === parser || file === parserModule)
            return options.ssr ? { id: parser, external: true } : demoParser;
          if (!options.ssr && file === wasm) return demoParser;
          return resolved;
        },
      },
    ],
    server: { fs: { allow: [repoRoot] } },
  },
});
