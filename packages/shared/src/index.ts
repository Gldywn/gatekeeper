// The types the app's window and its service share. Types only, no runtime: both sides import
// these with `import type`, so this file never ships as code.

export type AccessMode = "read" | "write" | "destructive";

export type RequestState =
  | "pending"
  | "leased"
  | "executing"
  | "approved"
  | "rejected"
  | "failed"
  | "expired"
  | "cancelled";

// Who proposed a request, embedded in it. The service's session record holds more.
export interface SessionMeta {
  sessionId: string;
  harness: string | null;
  project: string | null;
  sessionLabel: string | null;
}

// A request waiting for the person's decision, or running after it.
export interface Proposal {
  id: string;
  sql: string;
  intent?: string;
  createdAt: number;
  expiresAt: number;
  sessionId: string;
  session: SessionMeta | null;
}

// One decided request of the history: SQL and metadata, never result rows.
export interface ActivityEntry {
  // Null when it was decided before classes were recorded.
  verdict?: AccessMode | "unknown" | "blocked" | null;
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
  reason: string | null;
  error: string | null;
  rowCount: number | null;
  affectedRows: number | null;
  approval?: ApprovalAttribution;
  sensitivity?: SensitivityRecord;
  // The host's sealed rows or database message are kept for this request.
  kept?: boolean;
  // A person declined it. Absent when the service refused it itself.
  declinedBy?: "human";
  // A person's decline whose reason starts with words they typed, not only load check hints.
  reasonTyped?: boolean;
  // The load check had flagged the query when it was decided. Absent means not recorded,
  // never light: no estimate or table name is kept.
  heavy?: true;
}

// Older decisions mixed marks with SQL name guesses. Their source cannot be recovered.
export type SensitivityRecord =
  | ReviewFindings
  | {
      pii: boolean;
      value: boolean;
      client: boolean;
    };

export interface ReviewFindings {
  marks: ("personal_data" | "client_data")[];
  // Absent while checking, null concerns on failure, an empty array after a clear check.
  check?: {
    model: string;
    name: string;
    policy: string;
    concerns: string[] | null;
    reason?: "size";
  };
}

export interface ApprovalAttribution {
  source: "human" | "automatic";
  // The person confirmed a statement the classifier could not read.
  confirmed?: true;
  withoutAutoStop?: true;
}
