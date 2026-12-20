import { classifyQuery, type RiskVerdict, rank } from "./classify";

// The armed access mode. Ephemeral (in-memory only): it resets to "read" on load
// and on a connection switch, and is never persisted.
export type RiskMode = "read" | "write" | "destructive";

const MODE_RANK: Record<RiskMode, number> = { read: 0, write: 1, destructive: 2 };

export function modeRank(mode: RiskMode): number {
  return MODE_RANK[mode];
}

// The mode an approval is judged at. Auto mode approves reads only, whatever the human armed:
// an armed mode grants authority to the human's own approvals, never to automatic ones.
export function ceiling(mode: RiskMode, automatic: boolean): RiskMode {
  return automatic ? "read" : mode;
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

// How many statements of each class wait for a mode above the armed one. Unknown is left out:
// it runs on a confirmation of its own, in any mode. A blocked statement no mode can approve.
export interface ModeNeeds {
  write: number;
  destructive: number;
}

export function modeNeeds(verdicts: RiskVerdict[], mode: RiskMode): ModeNeeds {
  const needs: ModeNeeds = { write: 0, destructive: 0 };
  for (const v of verdicts) {
    if (v.blocked || (v.class !== "write" && v.class !== "destructive")) continue;
    if (rank(v.class) > modeRank(mode)) needs[v.class]++;
  }
  return needs;
}
