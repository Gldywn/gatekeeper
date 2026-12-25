import { engineFor } from "./engine";
import {
  type Columns,
  clientColumns,
  formatRef,
  piiColumns,
  type QueryOutput,
  type SchemaContext,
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
function outputSchema(tables: string[], output: QueryOutput | null): SchemaContext {
  const names = output?.names ?? [];
  return {
    tables,
    pii: piiColumns(names),
    client: clientColumns(names),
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
  return tables
    ? outputSchema(tables.map(formatRef), analyzeOutput(sql, databaseType, columns))
    : null;
}
