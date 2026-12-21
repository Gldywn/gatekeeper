import createModule from "pg-factory";
import { wasmBytes } from "../../packages/sql/src/pg/wasm";

// libpg-query starts a default instance on import, before the window supplies its own
// grammar. Give that first instance the same bytes so it never fetches a WASM file.
export default async function pgModule(options) {
  if (options) return createModule(options);
  const grammar = await WebAssembly.compile(wasmBytes);
  return createModule({
    instantiateWasm(imports, receive) {
      receive(new WebAssembly.Instance(grammar, imports));
    },
  });
}
