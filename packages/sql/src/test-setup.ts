import { registerEngines } from "./engine";
import { pgEngine } from "./pg/engine";
import { loadPgParser } from "./pg/parse";
import { wasmBytes } from "./pg/wasm";

// As the app registers its engines before it starts, so tests load the same parsers.
registerEngines({ postgresql: pgEngine });
if (!(await loadPgParser(wasmBytes))) throw new Error("PostgreSQL parser failed to load");
