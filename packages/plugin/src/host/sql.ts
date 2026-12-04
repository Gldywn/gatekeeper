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
}

export function sqlExecution(deps: {
  broker: Pick<BrokerClient, "executing" | "withdrawExecution">;
  run: RunSql;
  // The engine of the connection the next statement lands on.
  engine: () => string;
}): SqlExecution {
  // The text each request was delivered with, undefined once two deliveries disagreed. Pruned
  // lazily, on delivery and commit, so an idle tab keeps its entries until the next of either.
  type Delivered = { sql: string | undefined; expiresAt: number };
  const delivered = new Map<string, Delivered>();
  const attempts = new Map<
    string,
    { requestId: string; leaseId: string; sql: string; record: Delivered }
  >();
  const running = new Map<string, { engine: StopEngine; tag: string }>();
  let issued = 0;

  // A request's text and deadline never change, and the core runs nothing past its deadline.
  const prune = () => {
    const now = Date.now();
    for (const [id, p] of delivered) if (p.expiresAt <= now) delivered.delete(id);
  };

  return {
    remember({ id, sql, expiresAt }) {
      prune();
      const known = delivered.get(id);
      delivered.set(id, { sql: known && known.sql !== sql ? undefined : sql, expiresAt });
    },

    async commit({ requestId, leaseId, sql, approval, sensitivity, heavy }) {
      prune();
      // Only text the host received and the core's gate classified, both: a request delivered
      // twice with different text never runs.
      const record = delivered.get(requestId);
      const text = record?.sql;
      if (!record || text === undefined || text !== sql) return { ok: false };
      if (!(await deps.broker.executing(requestId, leaseId, approval, sensitivity, heavy)))
        return { ok: false };
      // A counter: randomUUID needs a secure context, which some Beekeeper frames lack.
      const attemptId = `attempt-${++issued}`;
      attempts.set(attemptId, { requestId, leaseId, sql: text, record });
      return { ok: true, attemptId };
    },

    // Consumed and dispatched before the first await, so a second run can never start.
    async run({ attemptId, stoppable }): Promise<QueryRows> {
      const attempt = attempts.get(attemptId);
      if (!attempt) throw new Error("Unknown execution attempt");
      attempts.delete(attemptId);
      // A delivery that replaced the record meanwhile is newer than this run and stays.
      if (delivered.get(attempt.requestId) === attempt.record) delivered.delete(attempt.requestId);
      const engine = deps.engine();
      const tag =
        stoppable && (engine === "postgresql" || engine === "mysql")
          ? stopTag(attempt.requestId, newStopToken())
          : undefined;
      if (tag) running.set(attemptId, { engine: engine as StopEngine, tag });
      try {
        // The tag is a plain leading comment: the statement the gate classified is unchanged.
        const result = await deps.run(tag ? `${tag} ${attempt.sql}` : attempt.sql);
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
      return deps.broker.withdrawExecution(attempt.requestId, attempt.leaseId);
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
