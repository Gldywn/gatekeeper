import { registerEngines } from "./engine";
import { nspEngine } from "./nsp/engine";
import { pgEngine } from "./pg/engine";
import { loadPgParser } from "./pg/parse";
import { wasmBytes } from "./pg/wasm";

// As the app registers its engines before it starts, so tests load the same parsers.
registerEngines({ postgresql: pgEngine, others: nspEngine });
if (!(await loadPgParser(wasmBytes))) throw new Error("PostgreSQL parser failed to load");
