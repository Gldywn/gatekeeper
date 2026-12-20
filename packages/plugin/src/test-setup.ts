import { registerEngines } from "../../sql/src/engine";
import { nspEngine } from "../../sql/src/nsp/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { wasmBytes } from "../../sql/src/pg/wasm";

// As main.ts does before the app starts, through the same hook, so tests load what Beekeeper loads.
registerEngines({ postgresql: pgEngine, others: nspEngine });
if (!(await loadPgParser(wasmBytes))) throw new Error("PostgreSQL parser failed to load");
