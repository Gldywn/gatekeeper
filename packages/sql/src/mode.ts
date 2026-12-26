import type { AccessMode } from "@gatekeeper/shared";
import { type RiskVerdict, rank } from "./risk";

// Whether a person may approve a statement: never a blocked one, any other up to the armed mode.
// No mode covers an unknown one, so its approval opens a confirmation of that one request.
export function permits(v: RiskVerdict, mode: AccessMode): boolean {
  if (v.blocked) return false;
  return v.class === "unknown" || rank(v.class) <= rank(mode);
}
