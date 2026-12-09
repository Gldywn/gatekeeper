import type { BrokerClient } from "../net/broker";
import { loadStatsSql, parseLoadStats } from "../sql/load";
import { catalogSql } from "../sql/pg/catalog";
import { readSearchPathSql, searchPathVerified } from "../sql/read-analysis";
import { type RunSql, runErrorText } from "../sql/readonly-probe";
import { newStopToken, readStop, type StopEngine, stopStatement, stopTag } from "../sql/stop";
import type { Proposal } from "../types";
import type { HostCatalog, HostExecution, QueryRows } from "./contract";

// The reference operations of a host that can only run SQL, shared by the Beekeeper and preview
// adapters. Another TypeScript host reuses them; any other host ports these queries.

export function sqlCatalog(rows: (sql: string) => Promise<Record<string, unknown>[]>): HostCatalog {
  return {
    searchPathSafe: async () => searchPathVerified(await rows(readSearchPathSql())),
    loadStats: async ({ relations }) =>
      parseLoadStats(relations, await rows(loadStatsSql(relations))),
    describe: async (request) => {
      let sql: string;
      try {
        sql = catalogSql(request);
      } catch {
        return null;
      }
      return rows(sql);
    },
  };
}

// The host sends affectedRows on every result (Beekeeper >= 5.4) but the SDK type does not
// declare it, so read it defensively: an absent count must stay absent rather than become a
// fabricated zero the agent would read as "changed nothing".
function affectedRowsOf(result: unknown): number | undefined {
  const value = (result as { affectedRows?: unknown } | undefined)?.affectedRows;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface SqlExecution extends HostExecution {
  // Called with every proposal the broker delivers, so commit runs only text the host received.
  remember(proposal: Pick<Proposal, "id" | "sql" | "expiresAt">): void;
  // Called with every renewal the broker acknowledged, so a run's deadline follows the lease.
  renewed(renewal: { id: string; leaseId: string; leaseExpiresAt: number }): void;
}

export function sqlExecution(deps: {
  broker: Pick<BrokerClient, "executing" | "withdrawExecution">;
  run: RunSql;
  // The engine of the connection the next statement lands on.
  engine: () => string;
}): SqlExecution {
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
  const running = new Map<string, { engine: StopEngine; tag: string }>();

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
      const engine = deps.engine();
      const tag =
        stoppable && (engine === "postgresql" || engine === "mysql")
          ? stopTag(attempt.requestId, newStopToken())
          : undefined;
      // The tag is a plain leading comment: the statement the gate classified is unchanged.
      const statement = tag ? `${tag} ${attempt.sql}` : attempt.sql;
      if (Date.now() >= attempt.deadline) throw new Error("Unknown execution attempt");
      attempts.delete(attemptId);
      const sent = deps.run(statement);
      // A delivery that replaced the record meanwhile is newer than this run and stays.
      if (delivered.get(attempt.requestId) === attempt.record) delivered.delete(attempt.requestId);
      if (tag) running.set(attemptId, { engine: engine as StopEngine, tag });
      try {
        const result = await sent;
        // runQuery resolves (never throws) with an `error` field when the engine rejects the
        // query or the connection is down; surface it so the agent gets "failed + reason".
        if (result.error) throw new Error(runErrorText(result.error));
        const first = result.results[0];
        return {
          rows: first?.rows ?? [],
          fields: (first?.fields ?? []).map((f) => ({ name: f.name })),
          affectedRows: affectedRowsOf(first),
        };
      } finally {
        running.delete(attemptId);
      }
    },

    async withdraw({ attemptId }) {
      const attempt = attempts.get(attemptId);
      if (!attempt) return false;
      // Revoked first: a refused withdrawal must not leave a runnable attempt behind.
      attempts.delete(attemptId);
      return deps.broker.withdrawExecution(attempt.requestId, attempt.leaseId, attemptId);
    },

    async stop({ attemptId }) {
      const target = running.get(attemptId);
      if (!target) return { kind: "notFound" };
      try {
        return readStop(target.engine, await deps.run(stopStatement(target.engine, target.tag)));
      } catch (err) {
        return { kind: "error", message: runErrorText(err) };
      }
    },
  };
}
