import { engineFor } from "./engine";
import type { Receipt, TableOps } from "./schema";

// What the connection's engine reads in a statement. Null when it cannot read it, so callers
// skip the annotation rather than show something wrong.
export function analyzeTableOps(sql: string, databaseType: string): TableOps | null {
  return engineFor(databaseType).tableOps(sql);
}

export function statementReceipt(sql: string, databaseType: string): Receipt | null {
  return engineFor(databaseType).receipt(sql);
}
