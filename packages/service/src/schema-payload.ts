import { type ConnectionSnapshot, connectionScopeKey } from "./connection.js";
import type { SchemaSnapshot } from "./schema.js";

// The plugin re-touches the snapshot ~every minute; past this it is presumed dead (plugin
// closed, or a lost schema-access-off), so the tool fails closed instead of serving it.
const SCHEMA_TTL_MS = 3 * 60_000;

// Claude Code moves an MCP result past 50,000 characters into a file the agent then has to
// page through; staying under it lowers that risk and the context cost, filters do the rest.
const SCHEMA_BUDGET_CHARS = 40_000;
// Room kept for the fixed-text hints, so the envelope never pushes the answer over budget.
const HINT_RESERVE = 1_000;

export interface SchemaFilter {
  schema?: string;
  tables?: string[];
}

// Serve the last-posted structure only when the human has schema access on, only for the
// connection it was captured against, and only while it is still fresh (see the TTL above).
export function schemaPayload(
  snap: SchemaSnapshot | null,
  conn: ConnectionSnapshot | null,
  now: number,
  filter: SchemaFilter = {},
): unknown {
  // Checked first: with no connection there is no dialect either, so the introspection query the
  // access-off answer suggests could not be written.
  if (!conn) {
    return {
      available: false,
      reason:
        "No plugin has reported a connection yet. Propose nothing until get_connection_info reports one.",
    };
  }
  if (!snap?.access) {
    return {
      available: false,
      reason:
        "Schema access is off for this connection (or not reported yet). Ask the human to turn on Schema access in the Gatekeeper plugin settings; until then, read table and column names with an introspection query against the engine's own catalog.",
    };
  }
  // Serve only while the snapshot's scope still matches the live connection. A switch (even
  // between same-named connections on different databases) or a forged/empty scope fails closed.
  if (!snap.scope || snap.scope !== connectionScopeKey(conn)) {
    return {
      available: false,
      reason: "The reported schema is stale (the connection changed); it will refresh shortly.",
    };
  }
  if (now - snap.capturedAt > SCHEMA_TTL_MS) {
    return {
      available: false,
      reason:
        "The schema has not been refreshed recently; the plugin may be closed or Schema access turned off. It returns once the plugin is open with Schema access on.",
    };
  }
  const { schema, tables: names } = filter;
  const matched = snap.tables.filter(
    (t) => (schema === undefined || t.schema === schema) && (!names || names.includes(t.name)),
  );
  const head = {
    available: true,
    connectionName: snap.connectionName,
    databaseType: conn.databaseType,
    databaseName: conn.databaseName,
    defaultSchema: conn.schema,
    capturedAt: snap.capturedAt,
    collectedAt: snap.collectedAt ?? null,
    complete: snap.complete ?? null,
    tableCount: snap.tables.length,
    excludedSchemas: snap.excludedSchemas ?? [],
    matched: matched.length,
  };
  // Only a pathological post (thousands of characters of catalog or schema names) gets here;
  // refusing beats an answer the budget no longer bounds.
  if (JSON.stringify(head).length > SCHEMA_BUDGET_CHARS / 2) {
    return {
      available: false,
      reason:
        "The schema's metadata is too large to serve; read table and column names with an introspection query.",
    };
  }
  const hints: string[] = [];
  // The snapshot changes only when the plugin re-collects, so a miss never proves absence.
  const asOf =
    head.complete === true ? " in this snapshot." : " in this snapshot, which may be incomplete.";
  if (schema !== undefined && !snap.tables.some((t) => t.schema === schema)) {
    hints.push(`The requested schema matches no schema${asOf}`);
  }
  const missing = names
    ? [...new Set(names)].filter((n) => !matched.some((t) => t.name === n)).length
    : 0;
  if (missing > 0) {
    hints.push(
      `${missing} requested table name(s) match no table${schema === undefined ? "" : " in the requested schema"}${asOf} Names are exact and unqualified, so pass the schema separately.`,
    );
  }
  const detail = withinBudget(head, matched);
  if (names || detail.length === matched.length) {
    if (detail.length < matched.length) {
      hints.push(
        `${matched.length - detail.length} matched table(s) did not fit in one response. Request them in smaller groups, or narrow with schema when one name matches in several schemas. A table that does not fit alone is too large for get_schema; read its columns with an introspection query.`,
      );
    }
    return response(head, "detail", detail, hints);
  }
  const index = withinBudget(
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
function withinBudget<T>(head: object, entries: T[]): T[] {
  let room = SCHEMA_BUDGET_CHARS - HINT_RESERVE - JSON.stringify({ ...head, tables: [] }).length;
  const kept: T[] = [];
  for (const entry of entries) {
    const size = JSON.stringify(entry).length + 1;
    if (size <= room) {
      kept.push(entry);
      room -= size;
    }
  }
  return kept;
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
