import { MAX_WAIT_MS, NOTIFY_COOLDOWN_MS, POLL_MS } from "./config.js";
import type { Notifier } from "./notify.js";
import { classifyRisk } from "./policy.js";
import { knownCount } from "./store/rows.js";
import type { GatekeeperRequest, RequestState, RequestStore } from "./store.js";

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

export class ServiceError extends Error {
  constructor(
    readonly code: "INVALID_SQL_POLICY" | "NO_SESSION_LABEL",
    detail: string,
  ) {
    super(`[${code}] ${detail}`);
    this.name = "ServiceError";
  }
}

export interface TerminalResult {
  status: "approved" | "rejected" | "failed" | "expired" | "cancelled";
  rows?: unknown[];
  fields?: unknown[];
  reason?: string;
  error?: string;
  /** True when the result rows are no longer available to the agent. */
  purged?: boolean;
  /** True when the plugin or the host capped the forwarded rows (see rowCount for the real total). */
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
    reason?: string | null;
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
    case "rejected":
      return { status: "rejected", reason: result.reason ?? undefined };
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

export interface SubmitInput {
  sessionId: string;
  sql: string;
  intent?: string;
  idempotencyKey?: string;
  harness?: string | null;
  harnessVersion?: string | null;
  project?: string | null;
}

// Omitting the notifier raises no alert, which is what keeps the test suite silent;
// the runtime shares one instance across its sessions.
export function submitQuery(store: RequestStore, input: SubmitInput, notifier?: Notifier): Ticket {
  // Advisory now: only empty input, a `;` before the end and a lone CR are refused here. A
  // write/destructive is forwarded and shown to the human, who arms the matching mode.
  const risk = classifyRisk(input.sql);
  if (!risk.ok) {
    throw new ServiceError(
      "INVALID_SQL_POLICY",
      risk.reason ?? "Only a single valid statement is allowed",
    );
  }
  // Gate every submission on a session label so a human can tell the agents apart
  // in the roster before deciding whether to approve their queries.
  const label = store.getSession(input.sessionId)?.sessionLabel;
  if (label === null || label === undefined || label.trim() === "") {
    throw new ServiceError(
      "NO_SESSION_LABEL",
      "Set a session label with set_session_label before proposing a query.",
    );
  }
  store.upsertSession({
    sessionId: input.sessionId,
    harness: input.harness,
    harnessVersion: input.harnessVersion,
    project: input.project,
  });
  const { request, created, deferred } = store.submitNew({
    sessionId: input.sessionId,
    sql: input.sql,
    intent: input.intent,
    idempotencyKey: input.idempotencyKey,
    // Stamp the risk class into the persisted policy for the audit trail.
    policy: { class: risk.class, ok: risk.ok },
  });
  // Guarded because the claim is a synchronous write on an already-accepted proposal:
  // losing an alert is acceptable, losing the agent's request id is not. A deferred alert
  // rings later, from the broker, once the plugin leaves the request to a human.
  if (created && !deferred && notifier?.active) {
    try {
      if (store.claimAlert(NOTIFY_COOLDOWN_MS)) {
        notifier.notify(label);
      }
    } catch {
      // deliberately ignored
    }
  }
  return toTicket(request, store.resultCutoff);
}

// The alerts the broker raises follow the GATEKEEPER_NOTIFY of the process serving the plugin,
// not the submitting agent's.
export function ring(store: RequestStore, notifier: Notifier, session: string | null): void {
  if (session !== null) notifier.notify(store.getSession(session)?.sessionLabel);
}

/** Hand requests from the plugin to a human; the session to `ring` for once the poll commits.
 * A failed write throws, so the poll fails and the plugin reports them again. */
export function handOff(store: RequestStore, notifier: Notifier, ids: string[]): string | null {
  return notifier.active && ids.length ? store.handOffAlerts(ids, NOTIFY_COOLDOWN_MS) : null;
}

/** The broker owner's periodic alerts: requests the plugin stopped covering, then reminders. */
export function ringDue(store: RequestStore, notifier: Notifier): void {
  if (!notifier.active) return;
  try {
    ring(store, notifier, store.releaseAlerts(NOTIFY_COOLDOWN_MS));
    if (notifier.sounds && store.remindAlerts(NOTIFY_COOLDOWN_MS)) notifier.remind();
  } catch {
    // Thrown from a timer it would end the process; the next sweep tries again.
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Read a ticket, optionally waiting (bounded) for it to reach a terminal state. */
export async function getQueryResult(
  store: RequestStore,
  sessionId: string,
  requestId: string,
  waitMs = 0,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  now: () => number = Date.now,
): Promise<Ticket> {
  let req = store.getForSession(requestId, sessionId);
  const deadline = now() + Math.max(0, Math.min(waitMs, MAX_WAIT_MS));
  while (!isTerminal(req.state) && now() < deadline) {
    await sleep(POLL_MS);
    req = store.getForSession(requestId, sessionId);
  }
  return toTicket(req, store.resultCutoff);
}

export interface SessionResult {
  requestId: string;
  intent: string | null;
  state: RequestState;
}

// Status of every recent request in the session at once, optionally waiting
// (bounded) until at least one still-open one resolves, so the agent can work in
// parallel and collect approvals as they land instead of blocking on one id.
export async function pollResults(
  store: RequestStore,
  sessionId: string,
  waitMs = 0,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  now: () => number = Date.now,
): Promise<{ results: SessionResult[]; pending: number }> {
  const openIds = store
    .listSessionRequests(sessionId)
    .filter((r) => !isTerminal(r.state))
    .map((r) => r.id);
  const deadline = now() + Math.max(0, Math.min(waitMs, MAX_WAIT_MS));
  while (openIds.length > 0 && now() < deadline) {
    const open = new Set(
      store
        .listSessionRequests(sessionId)
        .filter((r) => !isTerminal(r.state))
        .map((r) => r.id),
    );
    if (openIds.some((id) => !open.has(id))) {
      break;
    }
    await sleep(POLL_MS);
  }
  const rows = store.listSessionRequests(sessionId);
  return {
    results: rows.map((r) => ({ requestId: r.id, intent: r.intent, state: r.state })),
    pending: rows.filter((r) => !isTerminal(r.state)).length,
  };
}

/** Withdraw a pending or leased request the agent no longer wants. */
export function cancelQuery(store: RequestStore, sessionId: string, requestId: string): Ticket {
  return toTicket(store.cancel(requestId, sessionId), store.resultCutoff);
}
