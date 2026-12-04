import { classifyQuery, type RiskVerdict, rank } from "./classify";

// The armed access mode. Ephemeral (in-memory only): it resets to "read" on load
// and on a connection switch, and is never persisted.
export type RiskMode = "read" | "write" | "destructive";

const MODE_RANK: Record<RiskMode, number> = { read: 0, write: 1, destructive: 2 };

export function modeRank(mode: RiskMode): number {
  return MODE_RANK[mode];
}

// Whether a statement may run: never a blocked one, an unknown one only on the human's
// confirmation of that one request (`once`), any other up to the armed mode's rank.
export function permits(v: RiskVerdict, mode: RiskMode, once = false): boolean {
  if (v.blocked) return false;
  return v.class === "unknown" ? once : rank(v.class) <= modeRank(mode);
}

export function isApprovable(sql: string, databaseType: string, mode: RiskMode): boolean {
  return permits(classifyQuery(sql, databaseType), mode);
}
