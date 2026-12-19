import type { Scan, Tok } from "./format";
import type { LoadWalk } from "./load-plan";
import type { RiskVerdict } from "./risk";
import type { Columns, ParsedQuery, QueryOutput, Receipt, TableOps } from "./schema";

// What the plugin needs from a SQL parser, whichever engine's grammar backs it. Each method
// answers from that engine's own parse and returns null (or empty) when it cannot read the
// statement; the shared callers decide what an unread statement means.
export interface SqlEngine {
  // The grammar the engine reads SQL with, shown on the connection chip.
  readonly dialect: string;
  classify(sql: string): RiskVerdict | null;
  analyze(sql: string): ParsedQuery | null;
  tableOps(sql: string): TableOps | null;
  sensitiveLiterals(sql: string): string[];
  receipt(sql: string): Receipt | null;
  countsRows(sql: string): boolean | null;
  // The names of what it hands back, traced to their sources; columns come from the live connection.
  output(sql: string, columns?: Columns): QueryOutput | null;
  // What the load check reads: tables, joins, filters and locks; never null, covered says how far.
  load(sql: string): LoadWalk;
  // Its own scanner, which the display lays the statement out by; it returns null where none is
  // loaded.
  scan: Scan;
  // The cut the display colours and isolates by, null where it cannot be trusted: then the
  // statement shows plain.
  lex(sql: string): Tok[] | null;
}

type Engines = { postgresql: SqlEngine; others?: (databaseType: string) => SqlEngine };

let registered: Engines | undefined;

// Each host registers the engine modules it ships, so a bundle carries only the parsers its host
// reads with: the Mac app's window registers PostgreSQL's alone and leaves node-sql-parser out.
export function registerEngines(engines: Engines): void {
  registered = engines;
}

// The single place that maps Beekeeper's databaseType to a parser. Only a real PostgreSQL
// connection gets PostgreSQL's own grammar: Redshift or DuckDB merely look like it.
export function engineFor(databaseType: string): SqlEngine {
  const engine =
    databaseType === "postgresql" ? registered?.postgresql : registered?.others?.(databaseType);
  if (!engine) throw new Error(`No SQL engine registered for "${databaseType}"`);
  return engine;
}
