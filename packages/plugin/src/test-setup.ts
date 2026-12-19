import { registerEngines } from "./sql/engine";
import { nspEngine } from "./sql/nsp/engine";
import { pgEngine } from "./sql/pg/engine";
import { loadPgParser } from "./sql/pg/parse";
import { wasmBytes } from "./sql/pg/wasm";

// As main.ts does before the app starts, through the same hook, so tests load what Beekeeper loads.
registerEngines({ postgresql: pgEngine, others: nspEngine });
if (!(await loadPgParser(wasmBytes))) throw new Error("PostgreSQL parser failed to load");
