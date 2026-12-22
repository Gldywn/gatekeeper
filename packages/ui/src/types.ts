export type { AutoHold } from "@gatekeeper/shared";

import type {
  ActivityEntry,
  AutoHold,
  Proposal,
  RequestState,
  SessionMeta,
  SessionRoster,
} from "@gatekeeper/shared";
import type { LoadResult } from "../../sql/src/load";
import type { SchemaContext } from "../../sql/src/schema";
import type { HistResult } from "./result";

// Re-export the shared wire contract so existing `./types` imports keep resolving here.
export type { ActivityEntry, Proposal, RequestState, SessionMeta, SessionRoster };

export type CardState = "ready" | "approving" | "executing" | "posting" | "rejecting";

export type ConnectionState = "connecting" | "reconnecting" | "connected" | "error";

export type Presence = "active" | "idle" | "gone";

export interface Card extends Proposal {
  state: CardState;
  // Kept across redraws of the same request, never shared with a new card.
  endSeen?: boolean;
  // Keep the Copy column at the same width when the pane redraws mid-scroll.
  sqlPinned?: boolean;
  autoAttempt?: number;
  // A statement other than a read that a person approved, still running: Auto mode starts no
  // evaluation meanwhile. On the card, so the hold leaves with it on a connection switch.
  holdsAuto?: true;
  autoStatus?: string;
  // Why the last human approval stopped before the SQL ran: a plain fact, never an Auto mode hold.
  executionNotice?: string;
  /** Set once the query left for the provider, so the card can say what was shared. */
  autoSent?: boolean;
  /** The model Auto mode is asking about this card, named while it evaluates. */
  autoModel?: string;
  /** Why that model gave no verdict, as this plugin or the broker observed it. */
  autoFailure?: import("@gatekeeper/shared").EvaluationFailure;
  evaluation?: import("@gatekeeper/shared").AutoEvaluation;
  approval?: import("@gatekeeper/shared").ApprovalAttribution;
  authorityLost?: boolean;
  // Reported to the broker as waiting for a human under its current lease, so a deferred
  // alert rang; a new lease reports it again.
  handedOff?: boolean;
  // A load check settled for this card, so auto-deny has had its say on it.
  loadChecked?: boolean;
  // Host-side only: which tables/PII the query touches, for the human's eyes.
  // Never posted to the broker, so the agent never learns the schema.
  schema?: SchemaContext | null;
  // Raw flags from that analysis, posted with the decision for the audit trail: presence
  // only, so no table or column name ever reaches the broker.
  sensitivity?: import("@gatekeeper/shared").SensitivityRecord;
  // The flags the broker holds for this request, so the local row never shows a flag the trail
  // lacks. `standing` false after a withdrawal: the broker keeps them, the next post replaces them.
  decisionSensitivity?: {
    value: import("@gatekeeper/shared").SensitivityRecord | undefined;
    standing: boolean;
  };
  run?: RunState;
  // Host-side only, like schema. Auto mode and auto-deny read the settled promise; the card
  // renders loadResult, which starts with the SQL-only findings.
  load?: Promise<LoadResult>;
  loadResult?: LoadResult;
  loadSession?: number;
  // Set by the first decision posted while the card showed a Heavy query alert and never
  // cleared: a recheck (a schema change) or a withdrawn attempt does not undo that it was flagged.
  flaggedHeavy?: true;
}

// One approved execution, from the moment its SQL leaves for the host until it settles.
export interface RunState {
  // The host's attempt, which a stop names.
  attemptId: string;
  startedAt: number;
  // Captured at start, so a later settings change cannot stop a query approved under
  // another limit. 0 means no auto-stop.
  limitMs: number;
  // Why stopping is unavailable; absent, the host can stop this run.
  unavailable?: string;
  // Set the moment the host answers, before any posting, so no stop is sent after it.
  ended: boolean;
  stop?: StopState;
}

export interface StopState {
  // The first request wins: a later auto-stop never relabels the operator's click.
  by: "operator" | "limit";
  atMs: number;
  // pending: keep trying (not found yet); sent: the database accepted the cancel;
  // idle: nothing in progress, Stop is clickable again.
  state: "pending" | "sent" | "idle" | "committing";
  inFlight: boolean;
  attempts: number;
  sentAt?: number;
  error?: string;
}

export type ConnectionName = { name: string; settings?: { color?: string }; label?: string };

export interface HistItem {
  verdict?: ActivityEntry["verdict"];
  id: string;
  status: "approved" | "rejected" | "failed" | "expired";
  note: string;
  // How the plugin itself ended it ("blocked", "lease lost"...), never the raw error the note may be.
  outcome?: string;
  // The words a person typed when declining, kept apart so a typed "declined" is still theirs.
  reason?: string;
  declinedBy?: import("@gatekeeper/shared").DeclinedBy;
  // The server keeps this request's sealed rows; `result` holds them only once opened.
  kept?: boolean;
  sql: string;
  resolvedAt: number;
  connection: ConnectionName | string | null;
  session: SessionMeta | null;
  intent?: string;
  result?: HistResult;
  approval?: import("@gatekeeper/shared").ApprovalAttribution;
  evaluation?: import("@gatekeeper/shared").AutoEvaluation;
  autoHold?: AutoHold;
  // The exact rejection text the agent received, when there was one.
  sent?: string;
  autoDenied?: boolean;
  // The flags recorded with the decision, so the local row shows the same chips as the trail.
  sensitivity?: import("@gatekeeper/shared").SensitivityRecord;
  // The load check had flagged it when a decision was posted (Card.flaggedHeavy).
  heavy?: true;
}
