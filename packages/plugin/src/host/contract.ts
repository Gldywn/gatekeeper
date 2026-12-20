import type { AccessMode, ApprovalAttribution, SensitivityRecord } from "@gatekeeper/shared";
import type { Rel, StatRow } from "../../../sql/src/load";
import type { CatalogRequest } from "../../../sql/src/pg/catalog";
import type { ProbeOutcome } from "../../../sql/src/readonly-probe";
import type { StopOutcome } from "../../../sql/src/stop";
import type { BrokerClient } from "../net/broker";

// The in-page binding of the host contract: one method per operation, a rejected promise for an
// error answer, so a host outside the page can serve the same operations as JSON messages.

export interface ConnectionInfo {
  // Compared with ===: a host may send a number or a string.
  id: string | number;
  connectionName: string;
  databaseType: string;
  databaseName: string;
  defaultSchema?: string;
  readOnlyMode: boolean;
  // Opaque, no connection detail. Either one keeps same-named connections of two hosts, or of
  // two profiles of one host, from sharing a queue and history.
  hostKind?: string;
  profileId?: string;
}

export interface Column {
  name: string;
  type: string;
}
export interface Table {
  name: string;
  schema?: string;
}
export interface PrimaryKey {
  columnName: string;
  position: number;
}
export interface TableKey {
  fromColumn: string | string[];
  toTable: string;
  toSchema: string;
  toColumn: string | string[];
}
export interface TableIndex {
  columns: { name: string }[];
  unique: boolean;
  primary: boolean;
}
export interface TableRequest {
  table: string;
  schema?: string;
}

// Cells are not promised to be JSON: the host returns them as its driver does.
export interface QueryRows {
  fields: { name: string }[];
  rows: Record<string, unknown>[];
  affectedRows?: number;
  // The host stopped reading at its own cap: `rows` is a prefix, at least one more row existed,
  // and the total is unknown. Absent or false, `rows` is the whole result.
  truncated?: boolean;
}

export interface CommitRequest {
  requestId: string;
  leaseId: string;
  // The text the core's gate classified. The host refuses unless it is the text it received.
  sql: string;
  // The highest class the request may carry (destructive for one no parser read): an upper
  // bound for a host that guards access itself.
  access?: AccessMode;
  approval?: ApprovalAttribution;
  sensitivity?: SensitivityRecord;
  heavy?: true;
}

export interface HostExecution {
  // Reserves a single-use attempt on the text the host itself received for this request, and
  // refuses before contacting the broker when that text is not the one the gate classified.
  commit(request: CommitRequest): Promise<{ ok: true; attemptId: string } | { ok: false }>;
  run(request: { attemptId: string; stoppable: boolean }): Promise<QueryRows>;
  withdraw(request: { attemptId: string }): Promise<boolean>;
  stop(request: { attemptId: string }): Promise<StopOutcome>;
}

export interface HostCatalog {
  // Rejects when the read fails; false means the catalog schema does not come first.
  searchPathSafe(): Promise<boolean>;
  loadStats(request: { relations: Rel[] }): Promise<StatRow[] | null>;
  // null when the request cannot be described, which is not a failed query.
  describe(request: CatalogRequest): Promise<Record<string, unknown>[] | null>;
}

// The execution reservation is not here: only `execution` reaches it.
export type HostBroker = Pick<
  BrokerClient,
  | "paired"
  | "clearToken"
  | "openPairingPage"
  | "probe"
  | "exchange"
  | "pending"
  | "inflight"
  | "sessions"
  | "activity"
  | "resultArchive"
  | "renew"
  | "evaluate"
  | "checkEvaluator"
  | "result"
  | "postConnection"
  | "postSchema"
  | "touchSchema"
>;

export interface HostStorage {
  // `secret` selects the host's protected store.
  get<T = unknown>(request: { key: string; secret?: boolean }): Promise<T | null>;
  set(request: { key: string; value: unknown; secret?: boolean }): Promise<void>;
}

export interface SaveFileRequest {
  data: string;
  fileName: string;
  encoding?: "utf8" | "base64";
  filters?: { name: string; extensions: string[] }[];
}

export interface HostEvents {
  "schema.changed": undefined;
  "theme.changed": { css: string };
  "broadcast.message": { message: unknown };
}

export interface GatekeeperHost {
  connection: {
    get(): Promise<ConnectionInfo>;
    // null when this engine has no check.
    probeReadOnly(): Promise<ProbeOutcome | null>;
  };
  schema: {
    schemas(): Promise<string[]>;
    tables(request?: { schema?: string }): Promise<Table[]>;
    columns(request: TableRequest): Promise<Column[]>;
    primaryKeys(request: TableRequest): Promise<PrimaryKey[]>;
    outgoingKeys(request: TableRequest): Promise<TableKey[]>;
    indexes(request: TableRequest): Promise<TableIndex[]>;
  };
  catalog: HostCatalog;
  execution: HostExecution;
  broker: HostBroker;
  storage: HostStorage;
  clipboard: { writeText(request: { text: string }): Promise<void> };
  openExternal(request: { url: string }): Promise<void>;
  saveFile(request: SaveFileRequest): Promise<void>;
  setTitle(request: { title: string }): Promise<void>;
  log: { error(error: string | Error): void };
  theme: { get(): Promise<{ css: string }> };
  broadcast: { post(request: { message: unknown }): void };
  on<E extends keyof HostEvents>(event: E, handler: (payload: HostEvents[E]) => void): void;
}

type Callable = (...args: never[]) => unknown;
type OpsOf<T> = {
  [K in keyof T & string]: T[K] extends Callable
    ? K
    : { [M in keyof T[K] & string]: T[K][M] extends Callable ? `${K}.${M}` : never }[keyof T[K] &
        string];
}[keyof T & string];
export type HostOp = Exclude<OpsOf<GatekeeperHost>, "on">;

// The names a message host receives in `op`.
export const HOST_OPS = [
  "connection.get",
  "connection.probeReadOnly",
  "schema.schemas",
  "schema.tables",
  "schema.columns",
  "schema.primaryKeys",
  "schema.outgoingKeys",
  "schema.indexes",
  "catalog.searchPathSafe",
  "catalog.loadStats",
  "catalog.describe",
  "execution.commit",
  "execution.run",
  "execution.withdraw",
  "execution.stop",
  "broker.paired",
  "broker.clearToken",
  "broker.openPairingPage",
  "broker.probe",
  "broker.exchange",
  "broker.pending",
  "broker.inflight",
  "broker.sessions",
  "broker.activity",
  "broker.resultArchive",
  "broker.renew",
  "broker.evaluate",
  "broker.checkEvaluator",
  "broker.result",
  "broker.postConnection",
  "broker.postSchema",
  "broker.touchSchema",
  "storage.get",
  "storage.set",
  "clipboard.writeText",
  "openExternal",
  "saveFile",
  "setTitle",
  "log.error",
  "theme.get",
  "broadcast.post",
] as const satisfies readonly HostOp[];

export const HOST_EVENTS = [
  "schema.changed",
  "theme.changed",
  "broadcast.message",
] as const satisfies readonly (keyof HostEvents)[];

// Fails to compile when the interface gains an operation or an event the lists above lack.
type Holds<T extends true> = T;
export type HostListsComplete = Holds<
  [Exclude<HostOp, (typeof HOST_OPS)[number]>] extends [never]
    ? [Exclude<keyof HostEvents, (typeof HOST_EVENTS)[number]>] extends [never]
      ? true
      : false
    : false
>;
