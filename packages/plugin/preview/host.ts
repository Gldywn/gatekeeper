import { AUTO_KEY } from "../../sql/src/auto";
import { probeReadOnly, type SqlAnswer } from "../../sql/src/readonly-probe";
import type { GatekeeperHost, HostStorage } from "../src/host/contract";
import { type Runner, reservedExecution } from "../src/host/execution";
import { sqlCatalog, sqlRunner } from "../src/host/sql";
import { BrokerClient } from "../src/net/broker";
import { installBroker } from "./broker";
import { COLUMNS, CONNECTION, duplicateRows, SQL, scenario, weekRows } from "./fixtures";

// The host of the preview build (vite.preview.config.ts aliases #host here). Everything answers
// from memory: nothing is posted to a parent window, written to disk or opened outside the page.

// The operator's own broker listens on 9999: a preview never talks to it.
if (scenario.broker === 9999) throw new Error("[preview host] port 9999 is refused");
const realBroker = scenario.broker > 0 ? `http://127.0.0.1:${scenario.broker}` : undefined;

// A paired tab, so the preview opens on the queue, unless the scenario asks for the pairing screen.
const token = realBroker ? scenario.token : "preview-token";
const store = new Map<string, unknown>([
  ...(scenario.survey ? [] : [["gatekeeper.macSurvey", true] as const]),
  ...(scenario.paired && token ? [["enc:gatekeeper.token", token] as const] : []),
  // In-memory only: with a real broker the synthetic key would reach a real evaluator check.
  ...(scenario.evaluator && !realBroker
    ? [[`enc:${AUTO_KEY}`, "preview-synthetic-key"] as const]
    : []),
]);

const storage: HostStorage = {
  async get<T>({ key, secret }: { key: string; secret?: boolean }) {
    return (store.get(`${secret ? "enc:" : ""}${key}`) as T | undefined) ?? null;
  },
  async set({ key, value, secret }) {
    store.set(`${secret ? "enc:" : ""}${key}`, value);
  },
};

// Installed as this module loads, so the in-memory broker is in place before any app bootstrap
// under the preview config fetches, and its sealed rows share this storage's key.
installBroker(storage, realBroker);

const fields = (rows: Record<string, unknown>[]) =>
  Object.keys(rows[0] ?? {}).map((name) => ({ id: name, name }));

// The approved statements of the fixtures run here; the endpoint check gets a primary; every
// other statement (the catalog metadata reads) fails, as on an engine without them.
async function run(sql: string): Promise<SqlAnswer> {
  await new Promise((r) => setTimeout(r, scenario.delay));
  const text = sql.replace(/^\/\*.*?\*\/\s*/s, "");
  if (text.includes("pg_is_in_recovery")) {
    const rows = [{ replica: false, session_read_only: false, version: "PostgreSQL 16.4" }];
    return { results: [{ rows, fields: fields(rows) }] };
  }
  const known: [string, () => Record<string, unknown>[]][] = [
    [SQL.dup, duplicateRows],
    [SQL.active, weekRows],
    [
      SQL.plans,
      () => [
        { plan: "Business", revenue_eur: 182_400 },
        { plan: "Team", revenue_eur: 96_120 },
        { plan: "Starter", revenue_eur: 31_870 },
      ],
    ],
    [
      SQL.unpaid,
      () =>
        Array.from({ length: 12 }, (_, i) => ({
          invoice_number: `INV-2610-${1100 + i}`,
          amount_eur: 120 + i * 35,
          issued_at: `2026-10-${String(2 + i).padStart(2, "0")}`,
        })),
    ],
    [
      SQL.unread,
      () => [
        { month: "2026-10", paid_eur: 18_240 },
        { month: "2026-11", paid_eur: 21_015 },
      ],
    ],
  ];
  const hit = known.find(([q]) => q === text);
  if (!hit) {
    return { results: [], error: { message: "Not available in the preview" } };
  }
  const rows = hit[1]();
  return { results: [{ rows, fields: fields(rows) }] };
}

const broker = new BrokerClient({
  baseUrl: realBroker ?? "http://localhost:9999",
  tokenKey: "gatekeeper.token",
  storage,
  open: async (url) => console.info("[preview host] open", url),
  delivered: (proposal) => execution.remember(proposal),
  renewed: (renewal) => execution.renewed(renewal),
  name: scenario.name,
});

// With cut=N, a result longer than N rows stops there, as a host on the executor stops at its cap.
function cutAt(runner: Runner, cap: number): Runner {
  return {
    ...runner,
    prepare: (attempt) => {
      const send = runner.prepare(attempt);
      return async () => {
        const result = await send();
        return result.rows.length > cap
          ? { ...result, rows: result.rows.slice(0, cap), truncated: true }
          : result;
      };
    },
  };
}

const runner = sqlRunner({ run, engine: () => CONNECTION.databaseType });
const execution = reservedExecution({
  broker,
  runner: scenario.cut >= 0 ? cutAt(runner, scenario.cut) : runner,
});

export const host: GatekeeperHost = {
  connection: {
    get: async () => CONNECTION,
    probeReadOnly: () => probeReadOnly(CONNECTION.databaseType, run),
  },
  schema: {
    schemas: async () => ["public"],
    tables: async () => Object.keys(COLUMNS).map((name) => ({ name, schema: "public" })),
    columns: async ({ table }) => COLUMNS[table] ?? [],
    primaryKeys: async () => [{ columnName: "id", position: 0 }],
    outgoingKeys: async () => [],
    // Asked only for a table with a large estimate, which the failing catalog reads never give.
    indexes: async () => [],
  },
  catalog: sqlCatalog(async (sql) => {
    const result = await run(sql);
    if (result.error) throw new Error("Metadata query failed");
    return result.results[0]?.rows ?? [];
  }),
  execution,
  broker,
  storage,
  clipboard: {
    writeText: async ({ text }) =>
      console.info("[preview host] clipboard", `${text.length} characters`),
  },
  openExternal: async ({ url }) => console.info("[preview host] open", url),
  saveFile: async ({ fileName }) => console.info("[preview host] save", fileName),
  setTitle: async ({ title }) => {
    document.title = title;
  },
  log: { error: (error) => console.error("[preview host]", error) },
  theme: { get: async () => ({ css: "" }) },
  // A single tab: the election hears nobody and promotes this instance after its claim window.
  broadcast: { post: () => {} },
  on: () => {},
};
