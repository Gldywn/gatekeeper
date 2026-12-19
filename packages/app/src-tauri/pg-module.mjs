import { getRawAsset } from "node:sea";
import createModule from "pg-factory";

// libpg-query instantiates on import. Supply the embedded grammar from the first instance.
const grammar = new WebAssembly.Module(getRawAsset("libpg-query.wasm"));
export default function pgModule() {
  return createModule({
    instantiateWasm(imports, receive) {
      receive(new WebAssembly.Instance(grammar, imports));
    },
  });
}
