import type { ConnectionSnapshot } from "./connection.js";
import type { SchemaSnapshot } from "./schema.js";
import {
  claimAlert,
  handOffAlerts,
  releaseAlerts,
  remindAlerts,
  stampAuto,
} from "./store/alerts.js";
import { type ActivityCursor, listActivity, readArchive, readAudit } from "./store/audit.js";
import { getConnection, setConnection } from "./store/connection.js";
import { createContext, migrate, type StoreContext } from "./store/db.js";
import { approvalHost, asHolder, type LeaseGrant, takeLease } from "./store/host.js";
import {
  issuePairingCode,
  markPaired,
  markSeen,
  type PairingCode,
  type PairingLimits,
  pairedAt,
  type RedeemResult,
  redeemPairingCode,
} from "./store/pairing.js";
import {
  cancel,
  claimNext,
  get,
  getForSession,
  listInflight,
  listSessionRequests,
  markExecuting,
  recordEvaluation,
  renewLease,
  resolve,
  type SubmitOutcome,
  settleQueue,
  submit,
  sweep,
  withdrawExecution,
} from "./store/requests.js";
import { getSchema, setSchema, touchSchema } from "./store/schema.js";
import {
  getSession,
  heartbeatSession,
  listSessions,
  markSessionLeft,
  setSessionLabel,
  upsertSession,
} from "./store/sessions.js";
import type {
  ActivityEntry,
  AuditEntry,
  GatekeeperRequest,
  Outcome,
  RequestState,
  SessionMeta,
  SessionRoster,
  StoreOptions,
} from "./store/types.js";

export type { ActivityCursor } from "./store/audit.js";
export type { PairingCode, PairingLimits, RedeemResult } from "./store/pairing.js";
export type { SubmitOutcome } from "./store/requests.js";
export type {
  ActivityEntry,
  AuditEntry,
  GatekeeperRequest,
  Outcome,
  RequestState,
  SessionMeta,
  SessionRoster,
  StoreErrorCode,
  StoreOptions,
} from "./store/types.js";
export { HostRefusal, StoreError } from "./store/types.js";

// Thin facade: owns the one shared context and delegates each public method to
// the per-aggregate module that holds its body (and its whole transaction).
export class RequestStore {
  private readonly ctx: StoreContext;

  constructor(options: StoreOptions = {}) {
    this.ctx = createContext(options);
    migrate(this.ctx.db);
  }

  /** Enqueue a proposal. Callers that raise a desktop alert want `submitNew` instead. */
  submit(input: {
    sessionId: string;
    sql: string;
    intent?: string;
    idempotencyKey?: string;
    policy?: unknown;
  }): GatekeeperRequest {
    return submit(this.ctx, input).request;
  }

  /** Like `submit`, for the caller that needs to tell a new proposal from a replay. */
  submitNew(input: {
    sessionId: string;
    sql: string;
    intent?: string;
    idempotencyKey?: string;
    policy?: unknown;
  }): SubmitOutcome {
    return submit(this.ctx, input);
  }

  /** True for the one process allowed to raise a desktop alert in this window. */
  claimAlert(cooldownMs: number): boolean {
    return claimAlert(this.ctx, cooldownMs);
  }

  /** Record that the plugin reports in for this connection scope, or that none does. */
  stampAuto(scope: string | null): void {
    stampAuto(this.ctx, scope);
  }

  /** Hand these requests from the plugin to a human; the session to ring for, if this rings. */
  handOffAlerts(ids: string[], cooldownMs: number): string | null {
    return handOffAlerts(this.ctx, ids, cooldownMs);
  }

  /** Alert the requests the plugin no longer covers; the session to ring for, if this rings. */
  releaseAlerts(cooldownMs: number): string | null {
    return releaseAlerts(this.ctx, cooldownMs);
  }

  /** True when requests came due for their one reminder and this call claimed the window. */
  remindAlerts(cooldownMs: number): boolean {
    return remindAlerts(this.ctx, cooldownMs);
  }

  claimNext(
    hostId: string,
    leaseMs: number,
    connection: string | null = null,
  ): GatekeeperRequest | null {
    return claimNext(this.ctx, hostId, leaseMs, connection);
  }

  /** The host lease route: resume, hand over, or standby. */
  takeLease(
    hostId: string,
    request: { name?: string; connection?: Record<string, unknown> },
    leaseMs: number,
  ): LeaseGrant {
    return takeLease(this.ctx, hostId, request, leaseMs);
  }

  /** `fn` in one transaction, only for the holder of this generation; throws `HostRefusal`. */
  asHolder<T>(hostId: string, generation: number | null, fn: () => T, heartbeatMs?: number): T {
    return asHolder(this.ctx, hostId, generation, fn, heartbeatMs);
  }

  /** What get_connection_info reads, from one snapshot of the store. */
  context(): { connection: ConnectionSnapshot | null; approvalHost: string | null } {
    return this.ctx.db.transaction(() => ({
      connection: getConnection(this.ctx),
      approvalHost: approvalHost(this.ctx),
    }))();
  }

  /** What get_schema reads, from one snapshot of the store: the schema only with its connection. */
  schemaContext(): { connection: ConnectionSnapshot | null; schema: SchemaSnapshot | null } {
    return this.ctx.db.transaction(() => ({
      connection: getConnection(this.ctx),
      schema: getSchema(this.ctx),
    }))();
  }

  renewLease(id: string, leaseId: string, leaseMs: number): GatekeeperRequest {
    return renewLease(this.ctx, id, leaseId, leaseMs);
  }

  markExecuting(
    id: string,
    leaseId: string,
    approval?: import("@gatekeeper/shared").ApprovalAttribution,
    sensitivity?: import("@gatekeeper/shared").SensitivityRecord,
    heavy = false,
  ): GatekeeperRequest & { attemptId: string } {
    return markExecuting(this.ctx, id, leaseId, approval, sensitivity, heavy);
  }

  withdrawExecution(id: string, leaseId: string): void {
    withdrawExecution(this.ctx, id, leaseId);
  }

  recordEvaluation(
    id: string,
    leaseId: string,
    evaluation: import("@gatekeeper/shared").AutoEvaluation,
  ): void {
    recordEvaluation(this.ctx, id, leaseId, evaluation);
  }

  resolve(
    id: string,
    leaseId: string,
    outcome: Outcome,
    autoHold?: import("@gatekeeper/shared").AutoHold,
    sensitivity?: import("@gatekeeper/shared").SensitivityRecord,
    heavy = false,
  ): GatekeeperRequest {
    return resolve(this.ctx, id, leaseId, outcome, autoHold, sensitivity, heavy);
  }

  cancel(id: string, sessionId: string): GatekeeperRequest {
    return cancel(this.ctx, id, sessionId);
  }

  get(id: string): GatekeeperRequest | null {
    return get(this.ctx, id);
  }
  getForSession(id: string, sessionId: string): GatekeeperRequest {
    return getForSession(this.ctx, id, sessionId);
  }

  // Another process can commit to the same queue without waking this store.
  waitForDecision(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      signal?.throwIfAborted();
      const wake = () => {
        clearTimeout(timer);
        this.ctx.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.ctx.waiters.add(wake);
      signal?.addEventListener("abort", wake);
    });
  }

  listSessionRequests(
    sessionId: string,
  ): { id: string; intent: string | null; state: RequestState }[] {
    return listSessionRequests(this.ctx, sessionId);
  }

  sweep(): void {
    sweep(this.ctx);
  }

  settleQueue(): void {
    settleQueue(this.ctx);
  }

  get resultCutoff(): number {
    return this.ctx.now() - this.ctx.resultTtl;
  }

  readAudit(requestId?: string): AuditEntry[] {
    return readAudit(this.ctx, requestId);
  }

  setConnection(input: Record<string, unknown>): ConnectionSnapshot {
    return setConnection(this.ctx, input);
  }

  getConnection(): ConnectionSnapshot | null {
    return getConnection(this.ctx);
  }

  setSchema(input: Record<string, unknown>): SchemaSnapshot {
    return setSchema(this.ctx, input);
  }

  getSchema(): SchemaSnapshot | null {
    return getSchema(this.ctx);
  }

  touchSchema(): void {
    touchSchema(this.ctx);
  }

  upsertSession(input: {
    sessionId: string;
    harness?: string | null;
    harnessVersion?: string | null;
    project?: string | null;
  }): void {
    upsertSession(this.ctx, input);
  }

  heartbeatSession(sessionId: string): void {
    heartbeatSession(this.ctx, sessionId);
  }

  markSessionLeft(sessionId: string): void {
    markSessionLeft(this.ctx, sessionId);
  }

  setSessionLabel(sessionId: string, label: string): void {
    setSessionLabel(this.ctx, sessionId, label);
  }

  listSessions(connection: string | null): SessionRoster[] {
    return listSessions(this.ctx, connection);
  }

  listActivity(connection: string | null, limit = 200, before?: ActivityCursor): ActivityEntry[] {
    return listActivity(this.ctx, connection, limit, before);
  }

  readArchive(requestId: string, connection: string | null): Buffer | null {
    return readArchive(this.ctx, requestId, connection);
  }

  listInflight(hostId: string, connection: string | null): GatekeeperRequest[] {
    return listInflight(this.ctx, hostId, connection);
  }

  issuePairingCode(ttlMs: number, idleMs: number): PairingCode | null {
    return issuePairingCode(this.ctx, ttlMs, idleMs);
  }

  redeemPairingCode(submitted: string, limits: PairingLimits): RedeemResult {
    return redeemPairingCode(this.ctx, submitted, limits);
  }

  pairedAt(): number | null {
    return pairedAt(this.ctx);
  }

  markPaired(): void {
    markPaired(this.ctx);
  }

  markSeen(): void {
    markSeen(this.ctx);
  }

  getSession(sessionId: string): SessionMeta | null {
    return getSession(this.ctx, sessionId);
  }

  close(): void {
    this.ctx.db.close();
  }
}
