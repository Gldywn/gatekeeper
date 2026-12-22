import { loadPgParser } from "../../sql/src/pg/parse.js";
import { evaluate } from "./decision.js";
import { kevAdapter } from "./kev.js";
import { postgresInput } from "./postgres-input.js";

// Runs as a child process: like the app's service, it finds its channel on descriptor 0.
await loadPgParser();
const model = kevAdapter.connect("");
const signal = new AbortController().signal;
const result = await evaluate(model, postgresInput("SELECT 1"), Date.now() + 5000, signal);
process.stdout.write(JSON.stringify({ result, same: model === kevAdapter.connect("") }));
