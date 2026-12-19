import { defineConfig } from "vite";

export default defineConfig({
  assetsInclude: ["**/*.wasm"],
  plugins: [
    {
      // The window reads PostgreSQL only (registerEngines in main.ts). A shared module that pulls
      // node-sql-parser back in fails the build and the app tests instead of adding 2.7 MB.
      name: "no-node-sql-parser",
      // Before Vite's resolver, which would otherwise answer first.
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "node-sql-parser" || id.startsWith("node-sql-parser/"))
          throw new Error(`node-sql-parser must stay out of the app window (from ${importer})`);
      },
    },
  ],
});
