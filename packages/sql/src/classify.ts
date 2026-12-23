import { engineFor } from "./engine";
import { type RiskVerdict, unread } from "./risk";

export { type RiskClass, type RiskVerdict, rank } from "./risk";

// The risk gate: the connection engine's own parse when it can read the statement, else no class
// at all.
export function classifyQuery(sql: string, databaseType = "postgresql"): RiskVerdict {
  return engineFor(databaseType).classify(sql) ?? unread(sql);
}
