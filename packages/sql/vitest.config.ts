import { defineConfig } from "vitest/config";

export default defineConfig({
  // The grammar's WASM is inlined as bytes (src/pg/wasm.ts).
  assetsInclude: ["**/*.wasm"],
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
  },
});
