import { loadStatsSql, parseLoadStats } from "../../../sql/src/load";
import { catalogSql } from "../../../sql/src/pg/catalog";
import { type RunSql, runErrorText } from "../../../sql/src/readonly-probe";
import {
  newStopToken,
  readStop,
  type StopEngine,
  stopStatement,
  stopTag,
} from "../../../sql/src/stop";
import type { BrokerClient } from "../net/broker";
import { readSearchPathSql, searchPathVerified } from "../sql/read-analysis";
import type { HostCatalog } from "./contract";
import { type ReservedExecution, type Runner, reservedExecution } from "./execution";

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

// The runner of a host that can only run SQL: a stoppable statement carries a leading tag
// comment, and Stop cancels by that tag.
export function sqlRunner(deps: {
  run: RunSql;
  // The engine of the connection the next statement lands on.
  engine: () => string;
}): Runner {
  const running = new Map<string, { engine: StopEngine; tag: string }>();
  return {
    prepare({ attemptId, requestId, sql, stoppable }) {
      const engine = deps.engine();
      const tag =
        stoppable && (engine === "postgresql" || engine === "mysql")
          ? stopTag(requestId, newStopToken())
          : undefined;
      // The tag is a plain leading comment: the statement the gate classified is unchanged.
      const statement = tag ? `${tag} ${sql}` : sql;
      return () => {
        const sent = deps.run(statement);
        if (tag) running.set(attemptId, { engine: engine as StopEngine, tag });
        return (async () => {
          try {
            const result = await sent;
            // runQuery resolves (never throws) with an `error` field when the engine rejects
            // the query or the connection is down; surface it so the agent gets "failed + reason".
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
        })();
      };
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

export function sqlExecution(deps: {
  broker: Pick<BrokerClient, "executing" | "withdrawExecution">;
  run: RunSql;
  engine: () => string;
}): ReservedExecution {
  return reservedExecution({ broker: deps.broker, runner: sqlRunner(deps) });
}
