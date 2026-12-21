// The executor contract. Every value is plain JSON, so an executor in another process or another
// language can serve the same calls behind an adapter. Only the privileged side of a host calls
// it, with the text and deadline of an attempt it reserved itself; a UI never reaches it.

export type TlsConfig = { mode: "disable" } | { mode: "verify-full"; ca?: string };

export interface ExecutorConfig {
  // A DNS name or an IP address. A Unix-socket path is refused.
  host: string;
  port: number;
  database: string;
  user: string;
  // May be empty. Never looked up anywhere else.
  password: string;
  // `verify-full` trusts `ca` when given, otherwise the runtime's bundled roots.
  tls: TlsConfig;
  connectTimeoutMs: number;
  applicationName?: string;
}

export interface RunRequest {
  attemptId: string;
  sql: string;
  access: "read";
  // Epoch milliseconds. Nothing is dispatched at or after it.
  deadline: number;
  // Zero disables the statement timeout. Setup, cancellation and cleanup stay bounded.
  timeoutMs: number;
  maxRows: number;
  // UTF-8 bytes of the cells kept. A NULL counts nothing.
  maxBytes: number;
}

export interface Field {
  name: string;
  // An unsigned 32-bit PostgreSQL type OID.
  typeOid: number;
}

export type FailureKind = "refused" | "connection" | "timeout" | "cancelled" | "database";

export type RunOutcome =
  | { ok: true; fields: Field[]; rows: (string | null)[][]; truncated: boolean }
  | {
      ok: false;
      kind: FailureKind;
      message: string;
      // The SQLSTATE of the server's error, when it sent one; none after an encoding change.
      code?: string;
      // True once the approved statement was handed to the driver: it may have reached the server.
      dispatched: boolean;
    };

// `sent`: a stop applied during setup, or a cancel request whose write completed locally; the
// server never confirms one.
export type CancelOutcome =
  | { kind: "sent" }
  | { kind: "notFound" }
  | { kind: "error"; message: string };

export interface Executor {
  // Resolves for every expected failure; never rejects.
  run(request: RunRequest): Promise<RunOutcome>;
  cancel(request: { attemptId: string }): Promise<CancelOutcome>;
  // Idempotent. Resolves once every run and cancel transport of this executor has settled.
  close(): Promise<void>;
}
