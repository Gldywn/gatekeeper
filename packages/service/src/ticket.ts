import { switchReason } from "./queue.js";
import { knownCount } from "./store/rows.js";
import type { GatekeeperRequest, RequestState } from "./store/types.js";

const TERMINAL_STATES: ReadonlySet<RequestState> = new Set([
  "approved",
  "rejected",
  "failed",
  "expired",
  "cancelled",
]);

export function isTerminal(state: RequestState): boolean {
  return TERMINAL_STATES.has(state);
}

export interface TerminalResult {
  status: "approved" | "rejected" | "failed" | "expired" | "cancelled";
  rows?: unknown[];
  fields?: unknown[];
  reason?: string;
  gatekeeperWarnings?: string[];
  error?: string;
  /** True when the result rows are no longer available to the agent. */
  purged?: boolean;
  /** True when the host cut the rows (see rowCount for the real total). */
  truncated?: boolean;
  /** The true number of rows the query returned, even if `rows` was capped below it. Absent
   * when the host stopped reading at its own cap and the total is unknown. */
  rowCount?: number;
  /** Rows changed by an approved write. Absent means unknown, never zero. */
  affectedRows?: number;
}

export interface Ticket {
  requestId: string;
  state: RequestState;
  createdAt: number;
  expiresAt: number;
  terminal?: TerminalResult;
}

function terminalOf(req: GatekeeperRequest, resultCutoff: number): TerminalResult {
  const result = (req.result ?? {}) as {
    rows?: unknown[];
    fields?: unknown[];
    typedReason?: string;
    gatekeeperWarnings?: string[];
    error?: string;
    purged?: boolean;
    truncated?: boolean;
    rowCount?: number | null;
    affectedRows?: number;
  };
  switch (req.state) {
    case "approved":
      // The broker may be asleep or behind on its sweep, including on an idempotent retry.
      if (result.purged || req.decidedAt === null || req.decidedAt < resultCutoff) {
        const counts = {
          rowCount:
            knownCount(result.rowCount) ??
            (result.truncated || result.purged ? null : knownCount(result.rows?.length)),
          affectedRows: knownCount(result.affectedRows),
        };
        return {
          status: "approved",
          purged: true,
          rows: [],
          fields: [],
          ...(counts.rowCount !== null ? { rowCount: counts.rowCount } : {}),
          ...(counts.affectedRows !== null ? { affectedRows: counts.affectedRows } : {}),
        };
      }
      return {
        status: "approved",
        rows: result.rows ?? [],
        fields: result.fields ?? [],
        truncated: result.truncated ?? false,
        // Absent when the host cut the rows and no one knows the total, never their length.
        ...(typeof result.rowCount === "number"
          ? { rowCount: result.rowCount }
          : result.truncated
            ? {}
            : { rowCount: result.rows?.length ?? 0 }),
        ...(result.affectedRows !== undefined ? { affectedRows: result.affectedRows } : {}),
      };
    case "rejected": {
      // Older reasons can mix the person's words with hints, even when reasonTyped is true.
      const policy = req.policy as {
        targetRejection?: string;
        declinedBy?: string;
        reasonTyped?: boolean;
      } | null;
      const typed = policy?.declinedBy === "human" && policy.reasonTyped === true;
      return {
        status: "rejected",
        ...(policy?.targetRejection === "switch" && { reason: switchReason }),
        ...(typed && result.typedReason && { reason: result.typedReason }),
        ...(result.gatekeeperWarnings?.length && { gatekeeperWarnings: result.gatekeeperWarnings }),
      };
    }
    case "failed":
      return { status: "failed", error: result.error ?? "unknown" };
    case "expired":
      return { status: "expired" };
    default:
      return { status: "cancelled" };
  }
}

export function toTicket(req: GatekeeperRequest, resultCutoff: number): Ticket {
  const ticket: Ticket = {
    requestId: req.id,
    state: req.state,
    createdAt: req.createdAt,
    expiresAt: req.expiresAt,
  };
  if (isTerminal(req.state)) {
    ticket.terminal = terminalOf(req, resultCutoff);
  }
  return ticket;
}
