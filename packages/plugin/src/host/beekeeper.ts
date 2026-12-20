import {
  addNotificationListener,
  appStorage,
  broadcast,
  clipboard,
  getAppInfo,
  getColumns,
  getConnectionInfo,
  getOutgoingKeys,
  getPrimaryKeys,
  getSchemas,
  getTableIndexes,
  getTables,
  type JsonValue,
  log,
  openExternal,
  requestFileSave,
  runQuery,
  setTabTitle,
} from "@beekeeperstudio/plugin";
import { probeReadOnly } from "../../../sql/src/readonly-probe";
import { BrokerClient } from "../net/broker";
import type { GatekeeperHost, HostEvents, HostStorage } from "./contract";
import { sqlCatalog, sqlExecution } from "./sql";

// The only module that talks to Beekeeper Studio's plugin SDK. SDK exports are read inside
// functions only: tests mock the SDK partially, and a missing export throws when read.

const BROKER_URL = "http://localhost:9999";
const TOKEN_KEY = "gatekeeper.token";

// runQuery takes no connection id: the engine is the one Beekeeper last reported.
let engine = "";

const storage: HostStorage = {
  get: <T>({ key, secret }: { key: string; secret?: boolean }) =>
    secret ? appStorage.getItem<T>(key, { encrypted: true }) : appStorage.getItem<T>(key),
  set: ({ key, value, secret }) =>
    secret ? appStorage.setItem(key, value, { encrypted: true }) : appStorage.setItem(key, value),
};

const run = (sql: string) => runQuery(sql);

const broker = new BrokerClient({
  baseUrl: BROKER_URL,
  tokenKey: TOKEN_KEY,
  storage,
  open: (url) => openExternal(url),
  delivered: (proposal) => execution.remember(proposal),
  renewed: (renewal) => execution.renewed(renewal),
  name: "Beekeeper Studio",
});

const execution = sqlExecution({ broker, run, engine: () => engine });

export const host: GatekeeperHost = {
  connection: {
    async get() {
      const c = await getConnectionInfo();
      engine = c.databaseType;
      return {
        id: c.id,
        connectionName: c.connectionName,
        databaseType: c.databaseType,
        databaseName: c.databaseName,
        defaultSchema: c.defaultSchema,
        readOnlyMode: c.readOnlyMode,
      };
    },
    probeReadOnly: () => probeReadOnly(engine, run),
  },
  schema: {
    schemas: () => getSchemas(),
    tables: (request) => getTables(request?.schema),
    columns: ({ table, schema }) => getColumns(table, schema),
    primaryKeys: ({ table, schema }) => getPrimaryKeys(table, schema),
    outgoingKeys: ({ table, schema }) => getOutgoingKeys(table, schema),
    // Resolved on call: Beekeeper before 5.5 has no getTableIndexes.
    indexes: ({ table, schema }) => getTableIndexes(table, schema),
  },
  catalog: sqlCatalog(async (sql) => {
    const result = await runQuery(sql);
    if (result.error) throw new Error("Metadata query failed");
    return result.results[0]?.rows ?? [];
  }),
  execution,
  broker,
  storage,
  clipboard: { writeText: ({ text }) => clipboard.writeText(text) },
  openExternal: ({ url }) => openExternal(url),
  saveFile: (request) => requestFileSave(request),
  setTitle: ({ title }) => setTabTitle(title),
  log: { error: (error) => log.error(error) },
  theme: { get: async () => ({ css: (await getAppInfo()).theme.cssString }) },
  broadcast: { post: ({ message }) => broadcast.post(message as JsonValue) },
  on(event, handler) {
    const emit = handler as (payload: HostEvents[keyof HostEvents]) => void;
    if (event === "schema.changed") addNotificationListener("tablesChanged", () => emit(undefined));
    else if (event === "theme.changed")
      addNotificationListener("themeChanged", (theme) => emit({ css: theme.cssString }));
    else broadcast.on((message) => emit({ message }));
  },
};
