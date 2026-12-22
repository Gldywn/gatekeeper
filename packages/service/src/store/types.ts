import type { RequestState } from "@gatekeeper/shared";

// Re-export so the many `./types`/store imports of RequestState keep resolving here.
export type { RequestState };

export type StoreErrorCode =
  | "QUEUE_FULL"
  | "NOT_FOUND"
  | "NOT_OWNER"
  | "LEASE_CONFLICT"
  | "INVALID_STATE"
  | "IDEMPOTENCY_MISMATCH"
  | "BLOCKED";

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    detail: string,
  ) {
    super(`[${code}] ${detail}`);
    this.name = "StoreError";
  }
}

// Grants and claims bind to one revision of a saved profile.
export interface Destination {
  profileId: string;
  destinationRevision: string;
}

export interface GatekeeperRequest {
  id: string;
  createdAt: number;
  sessionId: string;
  sql: string;
  intent: string | null;
  idempotencyKey: string | null;
  state: RequestState;
  leaseId: string | null;
  leaseExpiresAt: number | null;
  leaseHolder: string | null;
  decidedAt: number | null;
  result: unknown;
  policy: unknown;
  expiresAt: number;
  profileId: string | null;
  destinationRevision: string | null;
  released: boolean;
  // The one reservation an executing request is under; null in every other state.
  attemptId: string | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  requestId: string;
  event: string;
  fromState: string | null;
  toState: string;
  sessionId: string | null;
  leaseHolder: string | null;
  sqlDigest: string | null;
  detail: string | null;
}

export type Outcome =
  | {
      status: "approved";
      rows: unknown[];
      fields: unknown[];
      // The plugin caps the rows it forwards so a bulk read never floods the agent
      // context; `truncated` says it capped, `rowCount` is the true pre-cap total. null when the
      // host cut the rows itself and no one knows the total; absent from a plugin that never
      // sent one, whose rows were the whole result.
      truncated?: boolean;
      rowCount?: number | null;
      // How many rows the statement changed, on a write only. Absent means the plugin had
      // no count to give, which is not the same as zero.
      affectedRows?: number;
      // The same result sealed by the plugin, opaque here; absent when it could not seal it.
      archive?: Buffer;
    }
  | {
      status: "rejected";
      // History keeps the combined text, including punctuation between the note and warnings.
      reason?: string;
      typedReason?: string;
      gatekeeperWarnings?: string[];
      declinedBy?: import("@gatekeeper/shared").DeclinedBy;
    }
  | { status: "failed"; error: string; archive?: Buffer };

export interface SessionMeta {
  sessionId: string;
  harness: string | null;
  harnessVersion: string | null;
  project: string | null;
  createdAt: number;
  lastSeen: number;
  lastActive: number;
  leftAt: number | null;
  sessionLabel: string | null;
}

export interface SessionRoster extends SessionMeta {
  pendingCount: number;
  lastIntent: string | null;
}

export interface ActivityEntry {
  id: string;
  createdAt: number;
  decidedAt: number | null;
  sessionId: string;
  harness: string | null;
  project: string | null;
  sessionLabel: string | null;
  sql: string;
  intent: string | null;
  state: RequestState;
  // Scalar outcome facts drawn from result_json only, never the result rows.
  reason: string | null;
  error: string | null;
  rowCount: number | null;
  affectedRows: number | null;
  approval?: import("@gatekeeper/shared").ApprovalAttribution;
  evaluation?: import("@gatekeeper/shared").AutoEvaluation;
  autoHold?: import("@gatekeeper/shared").AutoHold;
  sensitivity?: import("@gatekeeper/shared").SensitivityRecord;
  kept: boolean;
  declinedBy?: import("@gatekeeper/shared").DeclinedBy;
  reasonTyped?: boolean;
  // The classifier's verdict, the access the attempt was bound to and the mode armed at reservation.
  verdict: string | null;
  access: string | null;
  armedMode: string | null;
}

export interface StoreOptions {
  /** File path, or omit for a private in-memory database (tests). */
  path?: string;
  /** Injectable clock so lease/TTL logic is deterministic under test. */
  now?: () => number;
  /** How long a pending proposal lives before it self-expires. */
  proposalTtlMs?: number;
  /** Cap on un-terminal proposals per session (backpressure). */
  maxPendingPerSession?: number;
  /** How long an approved result is retained before its rows are stripped. */
  resultTtlMs?: number;
  /** How long technical audit events and unreferenced inactive sessions are kept. */
  retentionMs?: number;
  /** How long a session may be idle before the roster stops listing it. */
  rosterIdleTtlMs?: number;
}
