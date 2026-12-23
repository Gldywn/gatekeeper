import wasm from "libpg-query/wasm/libpg-query.wasm?inline";

// The window's content policy refuses every fetch, so the grammar travels inside the bundle. Needs
// Vite: the evaluations load the file from disk.
export const wasmBytes = Uint8Array.from(atob(wasm.slice(wasm.indexOf(",") + 1)), (c) =>
  c.charCodeAt(0),
);
