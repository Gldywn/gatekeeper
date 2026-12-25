import type { AccessMode } from "@gatekeeper/shared";
import type { Schema } from "./schema.js";

// What an agent reads about a connection. Never its host, user or credentials.
export interface ConnectionInfo {
  connectionName: string;
  databaseType: "postgresql";
  databaseName: string;
  schema: string | null;
  readOnly: boolean;
  mode: AccessMode;
  capturedAt: number;
}

// Claude Code moves an MCP result past 50,000 characters into a file the agent then has to
// page through; staying under it lowers that risk and the context cost, filters do the rest.
const SCHEMA_BUDGET_CHARS = 40_000;
// Room kept for the fixed-text hints, so the envelope never pushes the answer over budget.
const HINT_RESERVE = 1_000;

export interface SchemaFilter {
  schema?: string;
  tables?: string[];
}

export const schemaOff =
  "Schema access is off for this connection. Stop and ask the user to turn on Schema access in the connection’s Settings in Gatekeeper.";

// The structure as one agent asked for it, within the budget of one answer.
export function schemaPayload(schema: Schema, conn: ConnectionInfo, filter: SchemaFilter) {
  const { schema: wanted, tables: names } = filter;
  const matched = schema.tables.filter(
    (t) => (wanted === undefined || t.schema === wanted) && (!names || names.includes(t.name)),
  );
  const head = {
    available: true,
    connectionName: conn.connectionName,
    databaseType: conn.databaseType,
    databaseName: conn.databaseName,
    defaultSchema: conn.schema,
    capturedAt: conn.capturedAt,
    collectedAt: conn.capturedAt,
    complete: schema.complete,
    tableCount: schema.tables.length,
    // Named so the agent reads an omission rather than an absence.
    excludedSchemas: ["pg_catalog", "information_schema"],
    matched: matched.length,
  };
  const hints: string[] = [];
  // The structure was read a moment before, so a miss never proves absence.
  const asOf =
    head.complete === true ? " in this snapshot." : " in this snapshot, which may be incomplete.";
  if (wanted !== undefined && !schema.tables.some((t) => t.schema === wanted)) {
    hints.push(`The requested schema matches no schema${asOf}`);
  }
  const missing = names
    ? [...new Set(names)].filter((n) => !matched.some((t) => t.name === n)).length
    : 0;
  if (missing > 0) {
    hints.push(
      `${missing} requested table name(s) match no table${wanted === undefined ? "" : " in the requested schema"}${asOf} Names are exact and unqualified, so pass the schema separately.`,
    );
  }
  const { kept: detail, room } = withinBudget(head, matched);
  if (names || detail.length === matched.length) {
    if (detail.length < matched.length) {
      hints.push(
        `${matched.length - detail.length} matched table(s) did not fit in one response. Request them in smaller groups, or narrow with schema when one name matches in several schemas. A table that does not fit alone is too large for get_schema; read its columns with an introspection query.`,
      );
    }
    let remaining = room;
    let omitted = 0;
    const tables = detail.map((table) => ({
      ...table,
      columns: table.columns.map((column) => {
        if (!column.enum) return column;
        const size = ',"enum":'.length + JSON.stringify(column.enum).length;
        if (size <= remaining) {
          remaining -= size;
          return column;
        }
        omitted++;
        const { enum: _, ...bare } = column;
        return bare;
      }),
    }));
    if (omitted) {
      hints.push(
        `${omitted} enum list(s) did not fit. Request fewer tables or look up the type in the catalog.`,
      );
    }
    return response(head, "detail", tables, hints);
  }
  const { kept: index } = withinBudget(
    head,
    matched.map((t) => ({
      schema: t.schema,
      name: t.name,
      columnCount: t.columns.length,
      ...(t.incomplete ? { incomplete: true } : {}),
    })),
  );
  hints.push(
    "Too large for one response, so this lists tables without columns. Call get_schema with tables (and schema) to read the columns you need.",
  );
  if (index.length < matched.length) {
    hints.push(
      `Only ${index.length} of ${matched.length} tables are listed. Narrow with schema, or list the rest with an introspection query.`,
    );
  }
  return response(head, "index", index, hints);
}

// Keep whole entries that fit the budget once the envelope and its hints are counted, so
// the answer stays valid JSON and never ends mid-table.
function withinBudget<T>(head: object, entries: T[]) {
  let room = SCHEMA_BUDGET_CHARS - HINT_RESERVE - JSON.stringify({ ...head, tables: [] }).length;
  const kept: T[] = [];
  for (const entry of entries) {
    // Enum lists can use only the room left after choosing the tables.
    const size =
      JSON.stringify(entry, (key, value) => (key === "enum" ? undefined : value)).length + 1;
    if (size <= room) {
      kept.push(entry);
      room -= size;
    }
  }
  return { kept, room };
}

function response(head: object, mode: "detail" | "index", tables: unknown[], hints: string[]) {
  return {
    ...head,
    mode,
    returned: tables.length,
    ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
    tables,
  };
}
