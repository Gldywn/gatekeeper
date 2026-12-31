import { engineFor } from "./engine";
import {
  type Columns,
  clientColumns,
  formatRef,
  piiColumns,
  type QueryOutput,
  type SchemaContext,
  type TableRef,
} from "./schema";

// What leaves the database for the agent, as opposed to everything the statement mentions.
export function analyzeOutput(
  sql: string,
  databaseType: string,
  columns?: Columns,
): QueryOutput | null {
  return engineFor(databaseType).output(sql, columns);
}

// The reviewer's annotation: the statement's tables, and the personal and company data among the
// names of what it returns. Output that does not parse counts as untraced.
function outputSchema(tables: TableRef[], output: QueryOutput | null): SchemaContext {
  const aliases = new Set(output?.aliases);
  const names = output?.names.filter((n) => !aliases.has(n)) ?? [];
  const pii = piiColumns(names);
  const client = clientColumns(names);
  const flagged = new Set([...pii, ...client]);
  // Only the connection's search path tells which table an unqualified name is. Beside the same
  // name written with a schema, it could be either.
  const known = (schema: string | null, table: string) =>
    schema !== null || !tables.some((t) => t.schema !== null && t.name === table);
  const sources = output?.sources.filter((s) => flagged.has(s.column));
  const unsure = sources?.filter((s) => !known(s.schema, s.table)).map((s) => s.column);
  return {
    tables: tables.map(formatRef),
    pii,
    client,
    sources: sources?.filter((s) => known(s.schema, s.table)),
    own: output?.own.filter((n) => flagged.has(n) && !unsure?.includes(n)),
    complete: output?.complete ?? false,
  };
}

// SELECT * stays untraced until the inspection supplies the column names.
export function textSchema(
  sql: string,
  databaseType: string,
  columns?: Columns,
): SchemaContext | null {
  const tables = engineFor(databaseType).tables(sql);
  return tables ? outputSchema(tables, analyzeOutput(sql, databaseType, columns)) : null;
}
