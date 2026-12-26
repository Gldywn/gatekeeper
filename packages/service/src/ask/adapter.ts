import { fileURLToPath } from "node:url";

/** The argument that makes the app's own service speak to Claude instead. */
export const ROLE = "claude-adapter";

/** Starts the adapter from the sources. bundle.mjs puts the app's own executable here. */
export const adapter = [
  process.execPath,
  fileURLToPath(new URL("claude-adapter.mjs", import.meta.url)),
];
