// The wire contract between the server (producer) and the plugin (consumer). Types only,
// no runtime: both sides import these with `import type`, so this file never ships as code.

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

// Session identity carried on the wire: embedded in a proposal and shown in the roster.
// The server's fuller session record is a superset and assigns into this cleanly.
export interface SessionMeta {
  sessionId: string;
  harness: string | null;
  harnessVersion: string | null;
  project: string | null;
  sessionLabel: string | null;
}

export interface SessionRoster {
  sessionId: string;
  harness: string | null;
  harnessVersion: string | null;
  project: string | null;
  createdAt: number;
  lastSeen: number;
  lastActive: number;
  connection: string | null;
  leftAt: number | null;
  pendingCount: number;
  lastIntent: string | null;
  sessionLabel: string | null;
}

// A proposal offered to the plugin by GET /pending and /inflight.
export interface Proposal {
  id: string;
  sql: string;
  intent?: string;
  // Advisory server class; the plugin re-classifies authoritatively before it runs.
  class?: AccessMode | null;
  createdAt: number;
  expiresAt: number;
  leaseId: string;
  leaseExpiresAt: number;
  sessionId: string;
  session: SessionMeta | null;
}

// Host-side audit record served by GET /activity: SQL and metadata, never result rows.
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
  reason: string | null;
  error: string | null;
  rowCount: number | null;
  affectedRows: number | null;
  approval?: ApprovalAttribution;
  evaluation?: AutoEvaluation;
  autoHold?: AutoHold;
  sensitivity?: SensitivityRecord;
  // The plugin's sealed rows are kept for this approved request (GET /results/:id). Absent from
  // a broker that predates kept results, which keeps none.
  kept?: boolean;
  declinedBy?: DeclinedBy;
  // A person's decline whose reason starts with words they typed, not only load check hints.
  reasonTyped?: boolean;
  // The load check had flagged the query when a decision was posted. Absent means not recorded,
  // never light: no estimate or table name is kept.
  heavy?: true;
}

// Who declined: a person, the plugin's own gate refusing to run an approved statement, or the
// load check turning down a heavy query. Absent when not recorded, as on every older decision.
export type DeclinedBy = "human" | "gate" | "load";

// Frozen when the decision is recorded, so the trail never re-queries a schema that has
// since changed. Presence only; absent means not recorded, never "nothing sensitive".
export interface SensitivityRecord {
  pii: boolean;
  value: boolean;
  client: boolean;
}

// One page of GET /activity, newest first. A broker from before paging sends no `more`:
// its single page may have been cut, so an absent `more` never means "nothing older".
export interface ActivityPage {
  activity: ActivityEntry[];
  more?: boolean;
}

export interface AutoHold {
  /** The plugin attempted provider submission, not proof of provider receipt. */
  sent: boolean;
  reason: string;
  /** Why the evaluator gave no verdict, in the broker's diagnostic terms. */
  failure?: EvaluationFailure;
  /** The model that was asked. */
  model?: string;
}

export interface EvaluationFailure {
  stage: "timeout" | "network" | "http" | "response" | "input" | "cancelled" | "internal";
  /** The provider's HTTP status, never the broker's own. */
  status?: number;
}

export interface EvaluationInput {
  dialect: "postgresql";
  sql: string;
  // output: the value is returned or shapes a returned value. control: it filters, joins,
  // groups or orders. Both remain privacy-relevant.
  dependencies: {
    schema: string;
    table: string;
    column: string;
    type: string;
    usage: "output" | "control" | "both";
  }[];
  /** String and numeric values were replaced with stable positional parameters for sharing only. */
  withheldLiterals?: true;
}

export interface AutoEvaluation {
  provider: "typesafe" | "custom";
  model: string;
  policy:
    | "auto-beta-1"
    | "auto-beta-2"
    | "auto-beta-3"
    | "auto-beta-4"
    | "auto-beta-5"
    | "auto-beta-6"
    | "auto-beta-7"
    | "auto-beta-8"
    | "auto-v10";
  evaluatedAt: number;
  sqlDigest: string;
  eligible: boolean;
  reasons: string[];
  probabilities: Record<string, number>;
  /** The cutoffs in force when it was decided; absent from records made before they were kept. */
  thresholds?: Record<string, number>;
  /** Whether those were Gatekeeper's built-in cutoffs rather than the user's own. */
  builtIn?: boolean;
  /** A Custom server's origin, never its path. */
  endpoint?: string;
}

/** Which evaluator Auto mode asks, as the plugin sends it to the broker. */
export type EvaluatorConfig =
  | { provider: "typesafe"; model: "jev-1.13.0" }
  | { provider: "custom"; model: string; baseUrl: string };

export interface ApprovalAttribution {
  source: "human" | "automatic";
  evaluation?: AutoEvaluation;
}

/** What TypeSafe said about an API key: accepted, refused (401/403), or not reachable. */
export type KeyStatus = "valid" | "invalid" | "unavailable";
/** A connection test, which also says when the evaluator does not offer the chosen model. */
export type EvaluatorStatus = KeyStatus | "model-missing";

// The plugin POSTs ConnectionInput; the server stamps capturedAt and serves/stores the
// ConnectionSnapshot. Never carries host, user, or credentials; informational only.
export interface ConnectionInput {
  connectionName: string;
  databaseType: string;
  databaseName: string;
  schema: string | null;
  readOnly: boolean;
  mode: AccessMode;
  // Both join the scope key when set, so same-named connections of two hosts, or of two profiles
  // of one host, never share history. Opaque: they carry no connection detail.
  hostKind?: string;
  profileId?: string;
}

export interface ConnectionSnapshot extends ConnectionInput {
  capturedAt: number;
}

// Stamped by scripts/build-identity.mjs; no `dev` means a release-workflow build. The
// server sends its own on every authenticated answer as X-Gatekeeper-Server.
export interface BuildIdentity {
  version: string;
  dev?: { sha?: string; branch?: string };
}

// Every request header the plugin sends to the broker, pinned by a test on each side. An older
// server's CORS preflight blocks a header it does not list, so a new one is staged: the oldest
// server in the compatibility window allows it first (docs/ARCHITECTURE.md, Compatibility).
export const PLUGIN_REQUEST_HEADERS = [
  "Authorization",
  "Content-Type",
  "X-Gatekeeper-Connection",
  "X-Gatekeeper-Generation",
  "X-Gatekeeper-Host",
] as const;
