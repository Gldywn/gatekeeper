import type { StopOutcome } from "../../../sql/src/stop";
import type { Proposal } from "../../../ui/src/types";
import type { BrokerClient } from "../net/broker";
import type { HostExecution, QueryRows } from "./contract";

// The reservation bookkeeping of the execution operations: what was delivered, the deadline as
// renewals move it, single use and withdrawal. Every host shares it; a host supplies only the
// runner that hands an attempt's statement to its database.

export interface RunAttempt {
  attemptId: string;
  requestId: string;
  // The text the host received from the broker, which the core's gate classified.
  sql: string;
  // Epoch milliseconds: nothing is handed to the database at or after it.
  deadline: number;
  stoppable: boolean;
}

export interface Runner {
  // Builds the attempt's statement and returns its hand-off, both synchronously. The hand-off is
  // called once, right after the deadline check, and gives the statement to the driver before it
  // returns, or hands the attempt to a process that checks `deadline` again where it dispatches.
  prepare(attempt: RunAttempt): () => Promise<QueryRows>;
  // notFound for an attempt that is not running.
  stop(request: { attemptId: string }): Promise<StopOutcome>;
}

export interface ReservedExecution extends HostExecution {
  // Called with every proposal the broker delivers, so commit runs only text the host received.
  remember(proposal: Pick<Proposal, "id" | "sql" | "expiresAt">): void;
  // Called with every renewal the broker acknowledged, so a run's deadline follows the lease.
  renewed(renewal: { id: string; leaseId: string; leaseExpiresAt: number }): void;
}

export function reservedExecution(deps: {
  broker: Pick<BrokerClient, "executing" | "withdrawExecution">;
  runner: Runner;
}): ReservedExecution {
  // The text each request was last delivered with. Pruned lazily, on delivery and commit, so an
  // idle tab keeps its entries until the next of either.
  type Delivered = { sql: string; expiresAt: number };
  const delivered = new Map<string, Delivered>();
  // The latest lease deadline the broker acknowledged per request and lease, kept from the
  // moment the answer arrives: a renewal can be answered before the reservation is.
  const renewals = new Map<string, number>();
  const leaseKey = (requestId: string, leaseId: string) => `${requestId}\u0000${leaseId}`;
  const attempts = new Map<
    string,
    { requestId: string; leaseId: string; sql: string; record: Delivered; deadline: number }
  >();

  // A request's text and deadline never change, and the core runs nothing past its deadline.
  const prune = () => {
    const now = Date.now();
    for (const [id, p] of delivered) if (p.expiresAt <= now) delivered.delete(id);
    for (const key of renewals.keys()) {
      if (!delivered.has(key.slice(0, key.indexOf("\u0000")))) renewals.delete(key);
    }
  };

  return {
    remember({ id, sql, expiresAt }) {
      prune();
      delivered.set(id, { sql, expiresAt });
    },

    renewed({ id, leaseId, leaseExpiresAt }) {
      const key = leaseKey(id, leaseId);
      renewals.set(key, Math.max(renewals.get(key) ?? 0, leaseExpiresAt));
      for (const attempt of attempts.values()) {
        if (attempt.requestId === id && attempt.leaseId === leaseId) {
          attempt.deadline = Math.min(
            attempt.record.expiresAt,
            Math.max(attempt.deadline, leaseExpiresAt),
          );
        }
      }
    },

    async commit({ requestId, leaseId, sql, access, approval, sensitivity, heavy }) {
      // Read before pruning: a request whose deadline just passed reaches the broker, and the
      // core's final guard withdraws it, as the core decides on deadlines.
      const record = delivered.get(requestId);
      prune();
      // Runs only when the text the host last received is the text the core's gate classified.
      if (!record || record.sql !== sql) return { ok: false };
      const text = record.sql;
      const reserved = await deps.broker.executing(
        requestId,
        leaseId,
        approval,
        sensitivity,
        heavy,
        access,
      );
      if (!reserved) return { ok: false };
      // The broker hands a request over only once its lease ended: past this, it may have.
      const deadline = Math.min(
        record.expiresAt,
        Math.max(reserved.leaseExpiresAt, renewals.get(leaseKey(requestId, leaseId)) ?? 0),
      );
      attempts.set(reserved.attemptId, { requestId, leaseId, sql: text, record, deadline });
      return { ok: true, attemptId: reserved.attemptId };
    },

    // The statement is built first, so the deadline is read right before the hand-off to the
    // driver; consumed and dispatched before the first await, so a second run can never start.
    async run({ attemptId, stoppable }): Promise<QueryRows> {
      const attempt = attempts.get(attemptId);
      if (!attempt) throw new Error("Unknown execution attempt");
      const { requestId, sql } = attempt;
      const send = deps.runner.prepare({
        attemptId,
        requestId,
        sql,
        deadline: attempt.deadline,
        stoppable,
      });
      if (Date.now() >= attempt.deadline) throw new Error("Unknown execution attempt");
      attempts.delete(attemptId);
      const sent = send();
      // A delivery that replaced the record meanwhile is newer than this run and stays.
      if (delivered.get(requestId) === attempt.record) delivered.delete(requestId);
      return sent;
    },

    async withdraw({ attemptId }) {
      const attempt = attempts.get(attemptId);
      if (!attempt) return false;
      // Revoked first: a refused withdrawal must not leave a runnable attempt behind.
      attempts.delete(attemptId);
      return deps.broker.withdrawExecution(attempt.requestId, attempt.leaseId, attemptId);
    },

    stop: (request) => deps.runner.stop(request),
  };
}
