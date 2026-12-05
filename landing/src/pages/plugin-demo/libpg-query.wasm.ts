import { wasmBytes } from "../../../../packages/plugin/src/sql/pg/wasm";

// libpg-query starts loading its grammar the moment it is imported, from libpg-query.wasm next to
// the page, before a caller can hand it bytes. Served here, that first load is the demo's only
// one. The plugin's own bytes, so the file always matches the version the plugin pins.
export const GET = () =>
  new Response(wasmBytes, { headers: { "Content-Type": "application/wasm" } });
