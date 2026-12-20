import { defineConfig, mergeConfig } from "vite";
import app from "./vite.config";

// The app window in a browser, over the fixture host of preview/host.ts instead of the native
// host and its service: open /preview/index.html, or /preview/frame.html for a fixed size.
export default mergeConfig(
  app,
  defineConfig({
    envDir: false,
    cacheDir: "node_modules/.vite-preview",
    server: {
      host: "127.0.0.1",
      port: 5199,
      strictPort: true,
      open: false,
      // Native file events do not reach every sandboxed shell; polling keeps edits live.
      watch: { usePolling: true, interval: 300 },
    },
  }),
);
