import type {
  ApprovalAttribution,
  Proposal,
  ActivityEntry as RecordedEntry,
  SessionMeta as RecordedSession,
  SensitivityRecord,
} from "@gatekeeper/shared";
import type { LoadResult } from "../../sql/src/load";
import type { SchemaContext } from "../../sql/src/schema";
import type { HistResult } from "./result";

// Temporary numbers belong only to the window, never to the recorded session or export.
export type SessionMeta = RecordedSession & { sessionNumber?: number };
export type ActivityEntry = RecordedEntry & { sessionNumber?: number };

export interface Card extends Proposal {
  session: SessionMeta | null;
  // Kept across redraws of the same request, never shared with a new card.
  endSeen?: boolean;
  // Keep the Copy column at the same width when the pane redraws mid-scroll.
  sqlPinned?: boolean;
  autoStatus?: string;
  /** The model Auto mode is asking about this card, named while it evaluates. */
  autoModel?: string;
  // The last approval stopped before the SQL ran: a plain fact, never an Auto mode hold.
  notRun?: true;
  // For the person's eyes only: which tables and personal data the query touches.
  schema?: SchemaContext | null;
  // Present while the approved query runs.
  run?: RunState;
  loadResult?: LoadResult;
}

export interface RunState {
  startedAt: number;
  // Captured at start, so a later settings change cannot stop a query approved under
  // another limit. 0 means no auto-stop.
  limitMs: number;
  stop?: StopState;
}

export interface StopState {
  // pending: keep trying (not found yet); sent: the database accepted the cancel;
  // idle: nothing in progress, Stop is clickable again.
  state: "pending" | "sent" | "idle" | "committing";
  error?: string;
}

export type ConnectionName = {
  name: string;
  tag?: { name: string; color: string } | null;
  readOnly?: boolean;
  label?: string;
};

export interface HistItem {
  verdict: ActivityEntry["verdict"];
  id: string;
  status: "approved" | "rejected" | "failed" | "expired";
  // A failure's error, or what tells a cancelled request from an expired one.
  note: string;
  // The words a person typed when declining, kept apart so a typed "declined" is still theirs.
  reason?: string;
  declinedBy?: ActivityEntry["declinedBy"];
  sql: string;
  resolvedAt: number;
  connection: ConnectionName | null;
  session: SessionMeta | null;
  intent?: string;
  result?: HistResult;
  approval?: ApprovalAttribution;
  // The exact rejection text the agent received, when there was one.
  sent?: string;
  // Both lists use the same flags recorded with the decision.
  sensitivity?: SensitivityRecord;
  // The load check had flagged it when the decision was made.
  heavy?: true;
}
