import { checkValuesPg } from "../../sql/src/pg/checks.js";

// Schema access shares tables, columns, types, enum labels, the values a CHECK lists and keys,
// never a row, a default expression, a view or function body, or a comment. It comes from the
// database through the host, so each field is read defensively and every list is capped.

export interface SchemaColumn {
  name: string;
  type: string;
  primaryKey: boolean;
  required?: true;
  automatic?: true;
  enum?: { values: string[]; incomplete?: true };
}

export interface SchemaForeignKey {
  column: string;
  refTable: string;
  refColumn: string;
}

export interface SchemaTable {
  schema: string | null;
  name: string;
  columns: SchemaColumn[];
  foreignKeys: SchemaForeignKey[];
  // The host could not read this table's columns, or a cap cut them: an empty or short
  // column list then means "not collected", never "has none".
  incomplete?: true;
}

export interface Schema {
  tables: SchemaTable[];
  // false when a table or column listing failed, or a cap cut tables, columns, keys or a
  // name; null when the host did not say. Keys are best effort either way.
  complete: boolean | null;
}

const MAX_TABLES = 5000;
const MAX_COLUMNS = 1000;
const MAX_FKS = 1000;
const MAX_ENUM_VALUES = 100;
const MAX_STR = 512;

function str(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_STR) : "";
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function enumeration(input: unknown): SchemaColumn["enum"] {
  const labels = input as Record<string, unknown> | undefined;
  if (!Array.isArray(labels?.values)) return;
  const values = labels.values
    .slice(0, MAX_ENUM_VALUES)
    .filter((v): v is string => typeof v === "string" && v.length <= MAX_STR);
  const incomplete = labels.incomplete === true || values.length !== labels.values.length;
  return { values, ...(incomplete && { incomplete: true }) };
}

// Of two lists only the values in both are accepted, and their texts cannot tell: 1 is 1.0.
function checked(checks: unknown) {
  const lists = arr(checks).flatMap((check) => {
    const values = typeof check === "string" ? checkValuesPg(check) : null;
    return values ? [{ values }] : [];
  });
  return lists.length === 1 ? lists[0] : undefined;
}

function column(input: unknown): SchemaColumn {
  const c = (input ?? {}) as Record<string, unknown>;
  const labels = enumeration(c.enum ?? checked(c.checks));
  return {
    name: str(c.name),
    type: str(c.type),
    primaryKey: c.primaryKey === true,
    ...(c.required === true && { required: true }),
    ...(c.automatic === true && { automatic: true }),
    ...(labels && { enum: labels }),
  };
}

function foreignKey(input: unknown): SchemaForeignKey {
  const f = (input ?? {}) as Record<string, unknown>;
  return { column: str(f.column), refTable: str(f.refTable), refColumn: str(f.refColumn) };
}

function table(input: unknown): SchemaTable {
  const t = (input ?? {}) as Record<string, unknown>;
  const columns = arr(t.columns);
  const foreignKeys = arr(t.foreignKeys);
  // A cut type (a long MySQL enum list) or name would read as the real one.
  const cut = (v: unknown) => typeof v === "string" && v.length > MAX_STR;
  const incomplete =
    t.incomplete === true ||
    columns.length > MAX_COLUMNS ||
    foreignKeys.length > MAX_FKS ||
    cut(t.name) ||
    cut(t.schema) ||
    columns.some((c) => {
      const col = (c ?? {}) as Record<string, unknown>;
      return cut(col.name) || cut(col.type);
    });
  return {
    schema: t.schema == null ? null : str(t.schema),
    name: str(t.name),
    columns: columns.slice(0, MAX_COLUMNS).map(column),
    foreignKeys: foreignKeys.slice(0, MAX_FKS).map(foreignKey),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

export function sanitizeSchema(input: { tables: unknown[]; complete?: boolean }): Schema {
  const tables = input.tables.slice(0, MAX_TABLES).map(table);
  const gaps = input.tables.length > MAX_TABLES || tables.some((t) => t.incomplete);
  return { tables, complete: gaps ? false : (input.complete ?? null) };
}
