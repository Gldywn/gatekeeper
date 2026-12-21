import { formatSql } from "../../packages/sql/src/format.ts";
import { loadPgParser, type PgText, readPg, scanPg } from "../../packages/sql/src/pg/parse.ts";

export type Statement = { tokens: PgText["tokens"]; tree?: PgText["tree"] };

function parse(sql: string) {
  const parsed = readPg(sql);
  if (!parsed || parsed === "ambiguous") throw Error("Invalid demo SQL");
  return parsed;
}

// The display verifies its layout by scanning the reformatted text a second time.
export async function demoSql(queries: string[]) {
  if (!(await loadPgParser())) throw Error("Could not load PostgreSQL grammar");
  const statements = new Map<string, Statement>();
  for (const sql of new Set(queries)) {
    statements.set(sql, parse(sql));
    const formatted = formatSql(sql, scanPg);
    if (!formatted) throw Error("Could not format demo SQL");
    if (!statements.has(formatted)) statements.set(formatted, { tokens: parse(formatted).tokens });
  }
  // This goes inside an inert script element in the frame document.
  return JSON.stringify([...statements]).replaceAll("<", "\\u003c");
}
