export interface HistResult {
  // The grid and every export follow this order.
  fields: { name: string }[];
  /** Cells as PostgreSQL's own text, by field name. */
  rows: Record<string, string | null>[];
  /** Rows the query returned. null when the host cut the rows (total unknown), or when only an
   * Audit Trail entry is left and it recorded none. */
  rowCount: number | null;
  /** Rows a write changed. Absent means the host did not report it, never zero. */
  affectedRows?: number;
  truncated: boolean;
}
