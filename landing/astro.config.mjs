// @ts-check
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, passthroughImageService } from "astro/config";

// The design tokens come from the @gatekeeper/shared workspace package, whose files sit
// outside landing/; allow Vite's dev server to read the repo root so the symlink resolves.
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const sql = createRequire(new URL("../packages/sql/package.json", import.meta.url));
const demoParser = fileURLToPath(new URL("./src/pg-module.ts", import.meta.url));

export default defineConfig({
  // Canonical origin for absolute URLs (sitemap, SEO). Served at the domain root
  // on Vercel, so no `base` subpath is needed.
  site: "https://trygatekeeper.dev",
  // No build-time image optimization: assets are hand-tuned, so skip the native
  // sharp pipeline (which the workspace's allowBuilds gate would block anyway).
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
        resolveId(id, _importer, { ssr }) {
          if (id === "libpg-query")
            return ssr ? { id: sql.resolve(id), external: true } : demoParser;
          if (!ssr && id === "../../sql/src/pg/wasm") return demoParser;
        },
      },
    ],
    server: { fs: { allow: [repoRoot] } },
  },
});
