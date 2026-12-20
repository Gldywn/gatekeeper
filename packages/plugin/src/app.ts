import type {
  AccessMode,
  AutoEvaluation,
  AutoHold,
  BuildIdentity,
  DeclinedBy,
  SensitivityRecord,
} from "@gatekeeper/shared";
import { host } from "#host";
import { AUTO_THRESHOLDS, currentEvaluation, validEvaluation } from "../../sql/src/auto";
import { classifyQuery, type RiskClass } from "../../sql/src/classify";
import { engineFor } from "../../sql/src/engine";
import { statementReceipt } from "../../sql/src/inspect";
import { agentMessage, checkLoad, type LoadResult, planLoad } from "../../sql/src/load";
import {
  ceiling,
  type ModeNeeds,
  modeNeeds,
  modeRank,
  permits,
  type RiskMode,
} from "../../sql/src/mode";
import { textSchema } from "../../sql/src/output";
import {
  type EndpointReadOnly,
  hasProbe,
  type ProbeOutcome,
  runErrorText,
} from "../../sql/src/readonly-probe";
import { recordedSensitivity } from "../../sql/src/schema";
import { type StopOutcome, stopNote, stopUnavailable } from "../../sql/src/stop";
import { canEncrypt } from "../../ui/src/archive-availability";
import {
  type ActiveEvaluator,
  AXES,
  type Axis,
  activeEvaluator,
  agentPrompt,
  canonicalBaseUrl,
  DEFAULT_SETTINGS,
  EVALUATOR_STORAGE,
  type EvaluatorSettings,
  evaluatorConfig,
  firstMissing,
  keyRequired,
  keySlot,
  type Provider,
  parseSettings,
  recipient,
  settingsFor,
} from "../../ui/src/evaluator";
import { capitalize, clock, countsLabel, escapeHtml, relAge } from "../../ui/src/html";
import {
  agentBadge,
  alertTriangleIcon,
  botIcon,
  botOffIcon,
  checkIcon,
  chevronLeft,
  copyIcon,
  externalLinkIcon,
  gearIcon,
  helpCircleIcon,
  historyIcon,
  keyIcon,
  pencilIcon,
  schemaIcon,
  shieldCheckIcon,
  shieldQuestionIcon,
  terminalIcon,
  warnIcon,
  xIcon,
} from "../../ui/src/icons";
import { overflowCue } from "../../ui/src/overflow-cue";
import { entryFlags } from "../../ui/src/render/activity";
import {
  AUTO_APPROVED,
  autoIcon,
  autoPopHtml,
  refusalReason,
  SAVED_KEY_MASK,
} from "../../ui/src/render/auto";
import {
  accessSelector,
  cueLevel,
  modeDropdown,
  patchAccessCue,
  switchInput,
} from "../../ui/src/render/controls";
import { CANCELLED_NOTE, EXECUTION_UNKNOWN, NOT_DELIVERED_NOTE } from "../../ui/src/render/detail";
import {
  agentsStripHtml,
  auditItem,
  connTag,
  emptyListHtml,
  groupHeadHtml,
  paneEmptyHtml,
  queueRowHtml,
  recentRowHtml,
  stepsHtml,
} from "../../ui/src/render/inbox";
import {
  AUTO_EVALUATING,
  accessMatrix,
  type CardGate,
  cardGateFor,
  cardHtml,
  heavyBadge,
  LONG_RUN_MS,
  loadInner,
  paintLegend,
  placeLegendPop,
  readyActions,
  runsDirectly,
  sqlBody,
  UNREAD_SENTENCE,
} from "../../ui/src/render/queue";
import { presence } from "../../ui/src/render/roster";
import {
  VERSION_MISMATCH,
  versionDockHtml,
  versionDockTitle,
  versionGroupHtml,
} from "../../ui/src/render/version";
import { capResult, type HistResult } from "../../ui/src/result";
import type {
  Card,
  CardState,
  ConnectionState,
  HistItem,
  Presence,
  Proposal,
  RequestState,
  RunState,
  SessionRoster,
} from "../../ui/src/types";
import {
  fetchLatestRelease,
  parseServerIdentity,
  type VersionStatus,
  versionStatus,
} from "../../ui/src/version";
import { enter, type Loop, pulse, reveal } from "./anim";
import { SchemaAnnotator } from "./annotate";
import { protectedKeys, ResultArchive } from "./archive";
import type { ConnectionInfo, HostBroker, HostExecution } from "./host/contract";
import { takeOver } from "./modal";
import { evaluationFailure } from "./net/broker";
import { connectionScopeKey } from "./net/scope";
import { SingleInstance, type SingleInstanceWire } from "./net/singleinstance";
import { overlayScroll } from "./overlay-scroll";
import {
  agentLinkAge,
  agentLinkLabel,
  agentLinkStatusHtml,
  agentPopPlacement,
} from "./render/agentlink";
import { ConfirmModal, runSentence } from "./render/confirm";
import { connChipInner } from "./render/connchip";
import { type DbCheck, dbLink, dbLinkLabel, dbStatusHtml, nextCheckText } from "./render/dblink";
import { exportTriggerHtml } from "./render/export";
import { type LayerState, readOnlyView } from "./render/readonly";
import { collectSchema } from "./schema-collect";
import { filterSchema, type Settings, SettingsStore } from "./settings";
import { ActivityView } from "./views/activity";
import { DetailView } from "./views/detail";
import { ExportDialog } from "./views/export";
import { MacInvitation } from "./views/mac-invitation";
import { SettingsView } from "./views/settings";

const POLL_MS = 1000;
// Requests one poll reports as left to a human; the rest ride the next. The broker takes more.
const ATTENTION_MAX = 64;
const RENEW_MS = 15_000;
const TICK_MS = 1000;
// A query that started but is not in the database's activity yet gets a few ticks to appear.
const STOP_ATTEMPTS = 5;
const STOP_RETRY_MS = 10_000;
// Auto mode starts no new evaluation while this many automatic reads run. Beekeeper's default
// PostgreSQL pool holds 8 connections; this leaves room for Stop and the operator's own tabs,
// without reserving any.
const AUTO_RUNS_MAX = 3;
const CONN_CHECK_MS = 5000;
// Printable ASCII only, so a pasted key can never smuggle whitespace or control bytes.
const API_KEY_FORMAT = /^[\x21-\x7e]{1,4096}$/;
// What the human typed, or "" while the field still shows the saved-key mask.
const typedKey = (input?: HTMLInputElement | null): string => {
  const value = input?.value.trim() ?? "";
  return value.includes(SAVED_KEY_MASK[0]) ? "" : value;
};
// The evaluator page's control for what is still missing from the choice.
const FIELD_IDS: Record<string, string> = {
  baseUrl: "evBaseUrl",
  model: "evModel",
};
const fieldId = (missing: string): string =>
  FIELD_IDS[missing] ?? ((AXES as string[]).includes(missing) ? `evCut-${missing}` : missing);
// Re-touch the reported schema this often so it stays inside the server's TTL while the tab
// is active with schema access on; when the tab stops, the snapshot expires and is dropped.
const SCHEMA_HEARTBEAT_MS = 60_000;
// Coalesce a burst of DDL (tablesChanged) notifications into a single re-collection.
const SCHEMA_DEBOUNCE_MS = 2000;
const ROSTER_POLL_MS = 2000;
// The human starts their agent while looking at the no-broker screen, so re-probe
// on this cadence and move them on to pairing by themselves.
const PROBE_MS = 3000;
// Several probes long, so an agent started as the screen opens usually answers before the hint
// shows. A first launch that downloads the server can take longer and see it briefly.
const NO_SERVER_HINT_MS = 15_000;
// One scalar endpoint check on the user's database, possibly prod, while the tab is visible.
// The operator's bound: a dropped connection must show within about 15 s.
const CHECK_MS = 15_000;
// The deadline only stops waiting; it cannot cancel a catalog read already sent.
const LOAD_DEADLINE_MS = 5000;
const HEAVY_REASON = "Heavy query";
const AUTO_DENY_NOTE = "heavy query, auto-denied";
const AUTO_DENY_MESSAGE = "Rejected automatically by the load check.";

// The read-only layer help sentences, revealed by each row's "?" affordance. Each says where
// the layer sits between this plugin and the database, then what makes it read-only; the
// badge beside it gives the live state, so the text never changes with the mode.
const HELP_GATEKEEPER =
  "This plugin's approval gate, before Beekeeper. In Read-only mode it lets only reads through. A statement it cannot read runs if you confirm it.";
const HELP_BEEKEEPER =
  "The saved connection in Beekeeper, between this plugin and the database. With its read-only mode on, it blocks every write.";
const HELP_ENDPOINT =
  "The database server at the end of the connection. A read replica or a read-only server rejects every write.";

// The badge says on or off only in colour and shape, so the button's name carries it too.
function schemaAccessLabel(on: boolean): string {
  return `Schema access is ${on ? "on" : "off"}`;
}

const PRESENCE_ORDER: Record<Presence, number> = { active: 0, idle: 1, gone: 2 };

type InboxTab = "queue" | "audit";
// A card while it waits, a local result once decided (same id), or an Audit Trail entry, kept
// with the item it showed so the pane survives the feed being fetched again.
interface Selection {
  kind: "card" | "hist" | "audit";
  id: string;
  item?: HistItem;
}

// How a request this tab handled ended. `recorded`: the server acknowledged the decision, so it
// may be listed before the server's own page shows it; `kept`: its sealed rows went with it.
interface Finished {
  result?: HistResult;
  reason?: string;
  declinedBy?: DeclinedBy;
  recorded?: boolean;
  kept?: boolean;
  // The exact rejection text the agent received, and whether the load check sent it.
  sent?: string;
  autoDenied?: boolean;
}

function newInstanceId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const REPO_URL = "https://github.com/Gldywn/gatekeeper";
const ISSUES_URL = `${REPO_URL}/issues/new/choose`;
const RELEASES_URL = `${REPO_URL}/releases`;
const TROUBLESHOOTING_URL = `${REPO_URL}/blob/main/skills/install-gatekeeper/TROUBLESHOOTING.md`;
const STARRED_KEY = "gatekeeper.starred";

export function openMacShowcase(destination?: "survey"): Promise<void> {
  return host.openExternal({
    url:
      destination === "survey"
        ? "https://www.trygatekeeper.dev/#survey"
        : "https://www.trygatekeeper.dev",
  });
}

// Recently resolved follows the server at the sweep's own cadence, so expiries, cancellations
// and decisions made elsewhere show without a local guess.
const RECENT_REFRESH_MS = 5_000;

// Officially tested engines; every other Beekeeper database type gets the untested notice.
const DB_SUPPORTED = new Set(["postgresql", "mysql"]);
const DB_NAMES: Record<string, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  sqlserver: "SQL Server",
  sqlite: "SQLite",
  oracle: "Oracle",
  cassandra: "Cassandra",
  bigquery: "BigQuery",
  redshift: "Redshift",
  cockroachdb: "CockroachDB",
  duckdb: "DuckDB",
  libsql: "libSQL",
};
function dbDisplayName(type: string): string {
  return DB_NAMES[type] ?? (type ? type[0].toUpperCase() + type.slice(1) : "this database");
}
function dbNoticeKey(type: string): string {
  return `gatekeeper.dbnotice.${type}`;
}

const githubMark =
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';
const starGlyph =
  '<svg class="star" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>';
const feedbackGlyph =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22z"/><path d="M9.5 9h5M9.5 13h3"/></svg>';

function layerGlyph(state: LayerState): string {
  return state === "ok" ? shieldCheckIcon : state === "warn" ? warnIcon : shieldQuestionIcon;
}

export class Gatekeeper {
  private paired = false;
  private connectionName = "";
  private databaseType = "postgresql";
  // Ephemeral armed access mode: in-memory only, never persisted. Resets to "read"
  // on load, on a connection switch, and on re-pair.
  private mode: RiskMode = "read";
  // What the access button's badge last showed, so only news replays its entrance.
  private shownLevel: "write" | "destructive" | null = null;
  private shownTotal = 0;
  private autoEnabled = false;
  private autoGeneration = 0;
  private autoKey = "";
  private autoBusy = false;
  // Automatic executions still running. Never reset: each run decrements its own count when
  // it settles, even after a switch or a disable.
  private autoRuns = 0;
  // Moves when a person's write starts (Card.holdsAuto), so what Auto mode was evaluating or about
  // to run no longer holds. Apart from autoGeneration, which marks the reads already tried.
  private holdGeneration = 0;
  private autoAbort?: AbortController;
  private autoCard?: Card;
  // Proposals already waiting when Auto mode was switched on. Enabling delegates the
  // approvals to come, never the ones a human may already be weighing up.
  private autoDeferred = new Set<string>();
  // The evaluator and cutoffs Auto mode was switched on with, and the key slot it reads.
  private autoRule?: ActiveEvaluator;
  private autoSlot?: string;
  // What Settings keeps; undefined when the stored choice is damaged, so Auto mode waits for a
  // new one instead of falling back to TypeSafe.
  private evaluator: EvaluatorSettings | undefined = DEFAULT_SETTINGS;
  private keySaveTimer?: number;
  private pendingKey?: { slot: string; key: string };
  // The last key write, saves and removals chained in order, and its place in that order.
  private keyOps: Promise<boolean> = Promise.resolve(true);
  private keySeq = 0;
  // A destination whose key on screen was invalid or could not be saved, until a write succeeds.
  private keyIssues = new Map<string, "invalid" | "failed">();
  // Each slot's latest attempt, a save, a removal or an invalid draft, in keySeq order.
  private keyLatest = new Map<string, number>();
  // Only whether the current evaluator's key exists, so Settings can show it is set without
  // the key itself.
  private keySaved = false;
  private conn: {
    id: ConnectionInfo["id"];
    connectionName: string;
    databaseType: string;
    databaseName: string;
    schema: string | null;
    readOnly: boolean;
    hostKind?: string;
    profileId?: string;
  } | null = null;
  private readonly cards: Card[] = [];
  // Host-side schema annotation for the approval cards; owns its own column cache
  // and reads connGeneration through a getter so a mid-fetch switch invalidates it.
  private readonly annotator = new SchemaAnnotator({
    getColumns: (table, schema) => host.schema.columns({ table, schema }),
    catalog: host.catalog,
    getIndexes: (table, schema) => host.schema.indexes({ table, schema }),
    databaseType: () => this.databaseType,
    defaultSchema: () => this.conn?.schema ?? undefined,
    generation: () => this.connGeneration,
  });
  // Open deny forms and their in-progress reason text, keyed by card id, so a
  // half-typed reason survives a queue rebuild from a concurrent proposal.
  private readonly denyDrafts = new Map<string, string>();
  // Recently resolved: the newest decisions on this connection as the server records them, and
  // the ones this tab just made, shown at once until that page lists them.
  private recent: HistItem[] = [];
  private recentSig = "";
  private decided: HistItem[] = [];
  // Endings only this tab saw (an expiry, a lost lease, a result or decline not acknowledged):
  // shown in the open pane until the server's record of the same request replaces them.
  private readonly unrecorded = new WeakSet<HistItem>();
  private recentAt = 0;
  private recentLoading = false;
  private recentAgain = false;
  private readonly archive = new ResultArchive(protectedKeys(host.storage));
  private roster: SessionRoster[] = [];
  private rosterSig = "";
  private rosterLoops: Loop[] = [];
  private breatheLoop?: Loop;
  private prevCardIds = new Set<string>();
  private stripObserver?: ResizeObserver;
  private headObserver?: ResizeObserver;
  private overlayScrolls: (() => void)[] = [];
  private uncueCard?: () => void;
  private noticeRelease: (() => void) | undefined;
  // Agents the roster shows as there, and whether one is active, for the empty right pane.
  private liveAgents = 0;
  private agentsActive = false;
  // The Inbox: which list the left pane shows, and what each list has open on the right. Each
  // list keeps its own selection, so coming back to a tab finds what was open there. Only the
  // human's own decision moves it, to the next request waiting for them: a new proposal or a
  // live update never lands under the pointer.
  private tab: InboxTab = "queue";
  private readonly selection: Record<InboxTab, Selection | null> = { queue: null, audit: null };
  private polling = false;
  // One /pending call at a time: an answer overtaken by an older one would leave the broker
  // with a stale Auto mode report. A poke during a call asks for another right after it.
  private pollBusy = false;
  private pollAgain = false;
  private lastTitle = "";
  private lastConnCheck = 0;
  private connCheckInFlight = false;
  private connGeneration = 0;
  // Host-side endpoint check, reset per connection. endpointRO is the last verdict a passed
  // check confirmed (null: none yet); a later failure keeps it and only adds to the count.
  private endpointRO: EndpointReadOnly | null = null;
  // PostgreSQL 10+ and MySQL 8.0.19+ only can be stopped, see sql/stop.ts. Read once per
  // connection by the endpoint check and reset with it (resetCheck); a failed or dropped
  // re-check keeps it, so a schema change never blanks it.
  private serverVersion: string | null = null;
  private checkedAt = 0;
  private nextCheckAt = 0;
  private checkFailures = 0;
  private checkError: string | null = null;
  // Owned by the host call itself and released only when it settles, never by a reset, so a
  // connection switch can never stack a second check on a hung one.
  private checkInFlight = false;
  // What the header chip and its two popover parts last rendered (see renderConnLabel).
  private connEl: Element | null = null;
  private connHtml = "";
  private statusHtml = "";
  private layersHtml = "";
  private renewTimer?: number;
  private tickTimer?: number;
  private schemaTimer?: number;
  private schemaReportTimer?: number;
  private schemaReportSeq = 0;
  private pollTimer?: number;
  private probeTimer?: number;
  private noBrokerSince = 0;
  private pollFailures = 0;
  private pollGeneration = 0;
  private single?: SingleInstance;
  private wiredNotifications = false;
  private starred = false;
  // Bumped on every activate/deactivate so an async activate() that was overtaken by a
  // demotion bails before it starts polling (a standby must never touch the broker).
  private activeGen = 0;
  // The host lease generation this tab's queue runs under; undefined until a poll answers under
  // one, which starts the queue: live cards, the connection, the schema.
  private attachedGeneration?: number;
  // Another host holds the lease: this tab keeps polling and shows the standby screen.
  private hostStandby = false;
  private connectionState: ConnectionState = "connecting";
  // The last 2xx from the broker, 0 before the first one.
  private brokerAnsweredAt = 0;
  // The raw X-Gatekeeper-Server value last seen: undefined until the broker first answers
  // (the corner indicator stays hidden), null once it is missing or the broker is gone.
  private serverHeader: string | null | undefined = undefined;
  private serverIdentity: BuildIdentity | null = null;
  private latestRelease: string | null = null;
  private latestChecked = false;
  private readonly root: HTMLElement;
  private readonly broker: HostBroker = host.broker;
  private readonly execution: HostExecution = host.execution;
  private readonly settingsStore = new SettingsStore();
  private readonly detailView: DetailView;
  private readonly activityView: ActivityView;
  private readonly settingsView: SettingsView;
  private readonly macShowcase: string;
  private readonly invitation?: MacInvitation;
  private restoredQueue = false;
  private readonly exportDialog: ExportDialog;
  private readonly confirmModal: ConfirmModal;

  constructor(root: HTMLElement, showcase?: typeof openMacShowcase) {
    this.root = root;
    if (showcase) this.invitation = new MacInvitation(root, () => showcase("survey"));
    // The landing demo runs the same controller without this capability.
    this.macShowcase = showcase
      ? `<button class="mac-showcase" type="button" aria-label="Gatekeeper for Mac, Coming soon">
          <span>Gatekeeper for Mac</span><span class="mac-soon">Coming soon</span>${externalLinkIcon}
        </button>`
      : "";
    this.confirmModal = new ConfirmModal(root);
    this.detailView = new DetailView({
      root,
      annotator: this.annotator,
      databaseType: () => this.databaseType,
      loadRows: (id) => this.loadRows(id),
      closeMenus: () => this.closeFlyoutMenus(),
    });
    this.activityView = new ActivityView({
      root,
      broker: this.broker,
      connectionName: () => this.connectionName,
      scope: () => this.connScopeKey(),
      databaseType: () => this.databaseType,
      selected: () => this.selection.audit?.id ?? null,
      // The trail opens on its newest decision, or on what it keeps when it holds none.
      rendered: () => {
        this.openNewestAudit();
        this.applyAuditActions();
      },
    });
    this.exportDialog = new ExportDialog({
      root,
      broker: this.broker,
      scope: () => this.connScopeKey(),
      connectionName: () => this.connectionName,
      databaseType: () => this.databaseType,
    });
    this.settingsView = new SettingsView({
      root,
      settings: () => this.settingsStore.get(),
      mode: () => this.mode,
      auto: () => this.autoEnabled,
      keySaved: () => this.keySaved,
      evaluator: () => this.evaluator,
      version: () => versionGroupHtml(this.versionStatus()),
      macShowcase: this.macShowcase,
    });
    root.addEventListener("click", (e) => {
      // The confirm overlay is rebuilt on every open, so its copy button delegates off
      // the root like the modal's own actions. Copying leaves the dialog as it is.
      const copyInConfirm = (e.target as HTMLElement).closest<HTMLElement>(
        "#confirm [data-copy-sql]",
      );
      if (copyInConfirm) {
        void this.copySql(copyInConfirm);
        return;
      }
      if ((e.target as HTMLElement).closest("[data-auto-settings]")) {
        this.openAutoSettings();
        return;
      }
      const target = e.target as HTMLElement;
      // Only a person's activation may leave the host. Native buttons also send a click for Enter and Space.
      if (showcase && e.isTrusted && target.closest(".mac-showcase")) {
        void showcase().catch((err: unknown) =>
          host.log.error(err instanceof Error ? err : String(err)),
        );
        return;
      }
      if (target.closest("[data-evaluator-open]")) {
        this.settingsView.openEvaluator();
        return;
      }
      if (target.closest("[data-evaluator-back]")) {
        this.settingsView.back();
        return;
      }
      if (target.closest("[data-evaluator-test]")) {
        void this.testEvaluator();
        return;
      }
      if (target.closest("[data-key-remove]")) {
        void this.removeKey();
        return;
      }
      const copyPrompt = target.closest<HTMLElement>("[data-copy-prompt]");
      if (copyPrompt) {
        void this.copyAgentPrompt(copyPrompt);
        return;
      }
      if ((e.target as HTMLElement).closest("[data-export-open]")) {
        // A menu left open in the Inbox would sit under the modal, inert but still drawn.
        this.closeFlyoutMenus();
        this.exportDialog.open();
        return;
      }
      const toggle = (e.target as HTMLElement).closest<HTMLButtonElement | HTMLInputElement>(
        "[data-auto-toggle]",
      );
      if (toggle) void this.toggleAuto(toggle);
    });
    // The mask is not editable text: focusing clears it for a paste, leaving empty restores it.
    root.addEventListener("focusin", (e) => {
      const input = (e.target as HTMLElement).closest<HTMLInputElement>("[data-auto-key]");
      if (input?.value === SAVED_KEY_MASK) input.value = "";
    });
    root.addEventListener("focusout", (e) => {
      const input = (e.target as HTMLElement).closest<HTMLInputElement>("[data-auto-key]");
      if (input && !input.value && this.keySaved) input.value = SAVED_KEY_MASK;
    });
    root.addEventListener("input", (e) => {
      const target = e.target as HTMLElement;
      // A draft edit of the evaluator or a cutoff ends Auto mode at the first keystroke: the
      // old choice must not stay in force while the new one cannot be read yet.
      if (target.closest("[data-ev-field], [data-ev-cut]")) {
        this.invalidateAuto();
        return;
      }
      const input = target.closest<HTMLInputElement>("[data-auto-key]");
      const slot = this.evaluator && keySlot(this.evaluator);
      if (!input || !slot) return;
      // The slot is the destination on screen as the key is typed, not when it saves.
      this.pendingKey = { slot, key: typedKey(input) };
      window.clearTimeout(this.keySaveTimer);
      this.keySaveTimer = window.setTimeout(() => void this.flushKey(), 400);
    });
    root.addEventListener("change", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLInputElement | HTMLSelectElement>(
        "[data-ev-field], [data-ev-cut]",
      );
      if (el) void this.changeEvaluator(el);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        // The arm/confirm modal sits on top of everything; it swallows the first
        // Escape (cancelling) before any overlay beneath it can close.
        if (this.confirmModal.cancel()) {
          return;
        }
        if (this.exportDialog.close()) {
          return;
        }
        // An open mode or flyout menu swallows the first Escape so it dismisses without
        // also tearing down the overlay or popover it sits inside.
        if (
          this.closeModeMenus() ||
          this.closeFlyoutMenus() ||
          this.dismissAgentPop() ||
          this.dismissLegendPop() ||
          this.setAgentsPopOpen(false)
        ) {
          return;
        }
        // Then one layer per press: the enlarged rows, Settings, and in a
        // narrow tab the list behind an open item. The database notice stays until its own
        // buttons, whatever it covers.
        const notice = this.root.querySelector<HTMLElement>("#notice");
        if (notice?.hidden !== false && this.detailView.shrink()) {
          return;
        }
        const settings = this.root.querySelector<HTMLElement>("#settings");
        if (settings && !settings.hidden) {
          // The evaluator page first steps back to Settings, then Settings closes.
          if (!this.settingsView.back()) this.settingsView.close();
          return;
        }
        if (!notice?.hidden) {
          return;
        }
        const list = this.root.querySelector<HTMLElement>(".pane-list");
        if (this.root.querySelector('#inbox[data-show="detail"]') && list?.offsetParent === null) {
          this.showList();
        } else if (list?.offsetParent && !e.defaultPrevented && !e.isComposing && this.inInbox(e)) {
          // Wide: the last Escape closes the open item, once nothing above it took the key.
          this.closeSelection();
        }
      }
    });
    document.addEventListener("mouseover", (e) => this.enterPopGlyph(e));
    document.addEventListener("focusin", (e) => this.enterPopGlyph(e));
    // The agents list folded behind "+N more" closes on any click outside it.
    document.addEventListener("click", (e) => {
      const target = e.target as Element;
      if (!target.closest("#agentsPop, [data-agents-more]")) this.setAgentsPopOpen(false);
    });
    // A mode menu opens and closes on its trigger. A pick closes the menu first, which hands
    // the focus to the trigger: that is where the arm confirm returns it.
    document.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const trigger = target.closest<HTMLElement>("[data-mode-trigger]");
      if (trigger) {
        // Enter or Space on the trigger is a click with no pointer: it opens on the items.
        this.toggleModeMenu(trigger, e.detail === 0);
        return;
      }
      const opt = target.closest<HTMLElement>("[data-mode-opt]");
      if (opt) {
        const owner = opt.closest("[data-mode-menu]")?.parentElement;
        this.closeModeMenus();
        // A pointer pick need not have focused the item; the arm confirm returns to the opener.
        owner?.querySelector<HTMLElement>("[data-mode-trigger]")?.focus({ preventScroll: true });
        this.requestMode(opt.getAttribute("data-mode-opt") as RiskMode);
        return;
      }
      if (target.closest("[data-mode-menu]")) {
        return;
      }
      this.closeModeMenus();
    });
    document.addEventListener("keydown", (e) => this.onModeKey(e));
    // Focus leaving a mode control closes its menu, and stays where it went.
    document.addEventListener("focusin", (e) => {
      for (const menu of this.root.querySelectorAll<HTMLElement>("[data-mode-menu]")) {
        if (!menu.hidden && !menu.parentElement?.contains(e.target as Node)) {
          this.closeModeMenu(menu, false);
        }
      }
    });
    // Refresh the moment the tab is looked at again (reopened or refocused), so
    // the queue is never stale while the human is watching it.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.pokePoll();
      }
    });
    window.addEventListener("focus", () => this.pokePoll());
    window.addEventListener("pageshow", () => this.pokePoll());
  }

  async start(): Promise<void> {
    try {
      this.starred = (await host.storage.get<boolean>({ key: STARRED_KEY })) === true;
    } catch {
      this.starred = false;
    }
    // No stored choice is today's TypeSafe default; a damaged or unreadable one is no choice.
    try {
      const raw = await host.storage.get<unknown>({ key: EVALUATOR_STORAGE, secret: true });
      this.evaluator = raw === null ? DEFAULT_SETTINGS : parseSettings(raw);
    } catch {
      this.evaluator = undefined;
    }
    try {
      const slot = this.evaluator && keySlot(this.evaluator);
      this.keySaved = Boolean(
        slot && (await host.storage.get<string>({ key: slot, secret: true })),
      );
    } catch {
      this.keySaved = false;
    }
    // Gate the whole boot behind a cross-tab election: only the active instance talks to
    // the broker, the rest sit inert, so several open tabs never double-poll or race.
    this.single = new SingleInstance(
      {
        post: (m) => host.broadcast.post({ message: m }),
        subscribe: (h) =>
          host.on("broadcast.message", ({ message }) => h(message as SingleInstanceWire)),
        now: () => Date.now(),
        onActive: () => void this.activate(),
        onStandby: () => this.deactivate(),
      },
      newInstanceId(),
    );
    window.addEventListener("pagehide", () => this.single?.dispose());
    this.single.join();
  }

  private async activate(): Promise<void> {
    const gen = ++this.activeGen;
    void this.checkLatestRelease();
    this.paired = await this.broker.paired();
    try {
      const connection = await host.connection.get();
      if (gen !== this.activeGen) return;
      this.applyConnection(connection);
      this.lastConnCheck = Date.now();
    } catch {
      // Connection info is best-effort; the queue still works without it. A
      // failed initial read leaves lastConnCheck at 0 so the first tick retries.
    }
    // A demotion during the awaits above wins: bail before polling or rendering the shell.
    if (gen !== this.activeGen) {
      return;
    }
    if (!this.paired) {
      if (this.invitation) await this.invitation.skip();
      if (gen !== this.activeGen) return;
      await this.renderUnpaired();
      return;
    }
    await this.settingsStore.load(this.connectionName);
    if (gen !== this.activeGen) {
      return;
    }
    // A promotion may land on another connection than the last one this tab checked.
    this.resetCheck();
    this.renderShell();
    // The schema annotation caches columns per table; a DDL change invalidates it.
    if (!this.wiredNotifications) {
      this.wiredNotifications = true;
      host.on("schema.changed", () => {
        this.invitation?.dismiss();
        this.resetAuto("Schema changed. Enable Auto mode again after review");
        this.applyMode("read");
        this.connGeneration++;
        this.annotator.clearCache();
        for (const card of this.cards) this.startLoad(card, false);
        this.renderQueue();
        this.scheduleSchemaReport();
      });
    }
    this.polling = true;
    // Started now so the first seal rarely waits for it; sealing awaits it either way.
    if (canEncrypt()) {
      this.archive
        .ready()
        .catch((err: unknown) => host.log.error(err instanceof Error ? err : String(err)));
    }
    this.startQueue();
    this.maybeCheckEndpoint();
    void this.maybeShowDbNotice();
  }

  // The client is given the connection before anything can start its first lease call, which
  // carries it; the live cards and the schema follow the first answer under a lease (attach).
  private startQueue(): void {
    this.attachedGeneration = undefined;
    this.hostStandby = false;
    void this.reportConnection();
    void this.poll();
    void this.refreshRecent();
    void this.pollRoster(++this.pollGeneration);
    this.startTimers();
  }

  // Lost the election (another tab owns the slot): stop every broker-touching loop and
  // show the inert standby screen. A later promotion re-runs activate().
  private deactivate(): void {
    this.resetAuto("Tab ownership changed");
    this.mode = "read";
    this.connGeneration++;
    this.cards.length = 0;
    this.recent = [];
    this.recentSig = "";
    this.decided = [];
    this.annotator.clearCache();
    this.activeGen++;
    this.polling = false;
    this.pollGeneration++;
    // Another tab may own a different broker by the time this one is promoted again.
    this.serverHeader = undefined;
    this.serverIdentity = null;
    if (this.pollTimer !== undefined) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.renewTimer !== undefined) {
      window.clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
    if (this.tickTimer !== undefined) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    if (this.schemaTimer !== undefined) {
      window.clearInterval(this.schemaTimer);
      this.schemaTimer = undefined;
    }
    if (this.schemaReportTimer !== undefined) {
      window.clearTimeout(this.schemaReportTimer);
      this.schemaReportTimer = undefined;
    }
    for (const loop of this.rosterLoops) {
      loop.stop();
    }
    this.rosterLoops = [];
    this.breatheLoop?.stop();
    this.breatheLoop = undefined;
    this.rosterSig = "";
    this.resetInbox();
    this.stopProbe();
    this.renderStandby();
  }

  private renderStandby(): void {
    this.releaseShell();
    this.root.innerHTML = `
      <div class="standby">
        <div class="standby-card">
          <span class="standby-ico">${copyIcon}</span>
          <h1>Open in another tab</h1>
          <p>Only one tab can approve at a time, so two tabs never race an approval. This tab is inactive.</p>
          <button class="btn approve" id="takeover" type="button">Use Gatekeeper here</button>
        </div>
      </div>`;
    this.root
      .querySelector<HTMLButtonElement>("#takeover")
      ?.addEventListener("click", () => this.single?.takeOver());
  }

  // Which unpaired screen to show depends on whether a broker answers at all: with
  // none, a pairing field is a dead end, since the code it wants only exists once
  // the server has run.
  private async renderUnpaired(errorMessage = ""): Promise<void> {
    const gen = this.activeGen;
    const alive = await this.broker.probe();
    if (gen !== this.activeGen) {
      return;
    }
    if (alive) {
      this.renderPairing(errorMessage);
    } else {
      this.renderNoBroker();
    }
  }

  // Mounted once and kept between probes: a rebuild every probe would drop the keyboard focus,
  // and the hint's wait counts from the first failed probe.
  private renderNoBroker(): void {
    this.stopProbe();
    if (!this.root.querySelector("#no-broker")) {
      this.releaseShell();
      this.noBrokerSince = Date.now();
      this.root.innerHTML = `
      <div class="standby" id="no-broker">
        <div class="standby-card">
          <span class="standby-ico">${terminalIcon}</span>
          <h1>Start your agent once</h1>
          <p>A running Gatekeeper MCP server is required to pair this tab.
            Start the agent you configured it in (Claude Code, Codex, ...) and this screen moves on by itself.</p>
          <div class="no-broker-hint" hidden>${stepsHtml("Still nothing? Check your agent.", [
            [botIcon, "Gatekeeper is in its MCP config", "and shows as connected."],
            [historyIcon, "Restart the agent session", "after you change that config."],
            [
              helpCircleIcon,
              "If it says the server failed",
              `or the connection closed, see the <button class="pair-link" id="troubleshoot" type="button">troubleshooting guide ${externalLinkIcon}</button>`,
            ],
          ])}</div>
          <button class="btn approve" id="recheck" type="button">Check again</button>
        </div>
      </div>`;
      this.root
        .querySelector<HTMLButtonElement>("#recheck")
        ?.addEventListener("click", () => void this.renderUnpaired());
      this.root
        .querySelector<HTMLButtonElement>("#troubleshoot")
        ?.addEventListener("click", () => void host.openExternal({ url: TROUBLESHOOTING_URL }));
    }
    const hint = this.root.querySelector<HTMLElement>(".no-broker-hint");
    if (hint) hint.hidden = Date.now() - this.noBrokerSince < NO_SERVER_HINT_MS;
    this.probeTimer = window.setTimeout(() => void this.renderUnpaired(), PROBE_MS);
  }

  private stopProbe(): void {
    if (this.probeTimer !== undefined) {
      window.clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
  }

  // Both star links dismiss the highlight on the home screen.
  private async markStarred(): Promise<void> {
    if (this.starred) {
      return;
    }
    this.starred = true;
    for (const el of this.root.querySelectorAll(".cta-fab.star")) {
      el.classList.remove("twinkle");
    }
    try {
      await host.storage.set({ key: STARRED_KEY, value: true });
    } catch {
      // A failed write only brings the highlight back on the next launch.
    }
  }

  // Show the "not officially tested" notice on every connection to an untested engine, unless
  // the human dismissed it for that engine with "Don't show this again".
  private async maybeShowDbNotice(): Promise<void> {
    const type = this.conn?.databaseType ?? "";
    if (!type || DB_SUPPORTED.has(type)) {
      return;
    }
    let hushed = false;
    try {
      hushed = (await host.storage.get<boolean>({ key: dbNoticeKey(type) })) === true;
    } catch {
      hushed = false;
    }
    // A connection switch during the async read may have changed the engine; re-check.
    if (hushed || this.conn?.databaseType !== type) {
      return;
    }
    const overlay = this.root.querySelector<HTMLElement>("#notice");
    if (overlay) {
      // A modal dialog like Settings and the confirms; with no opener left, the open tab. Rows
      // enlarged meanwhile go back first, so the two holds never stack.
      if (overlay.hidden) {
        this.detailView.shrink(false);
        this.noticeRelease = takeOver(overlay, () =>
          this.root.querySelector<HTMLElement>('[data-tab][aria-selected="true"]'),
        );
      }
      overlay.innerHTML = this.dbNoticeHtml(type);
      overlay.hidden = false;
      overlay.querySelector<HTMLElement>("[data-notice-continue]")?.focus({ preventScroll: true });
    }
  }

  private hideDbNotice(): void {
    const overlay = this.root.querySelector<HTMLElement>("#notice");
    if (overlay) {
      overlay.hidden = true;
      overlay.innerHTML = "";
    }
    this.noticeRelease?.();
    this.noticeRelease = undefined;
  }

  private dbNoticeHtml(type: string): string {
    const name = escapeHtml(dbDisplayName(type));
    return `<div class="detail-card db-notice" role="dialog" aria-modal="true" aria-labelledby="dbnTitle">
        <h2 class="dbn-title" id="dbnTitle"><span class="dbn-ico">${alertTriangleIcon}</span>Not officially tested with ${name} yet</h2>
        <p class="dbn-body">SQL execution uses Beekeeper Studio's database APIs. PostgreSQL and MySQL are officially tested so far. Support for ${name} has not been verified end to end.</p>
        <div class="dbn-enc">
          <div class="dbn-h">Help make ${name} official</div>
          <p class="dbn-p">This project is open source. If you run it on ${name} and can help put it through its paces, even a short set of test notes or a small fix is enough for us to move it onto the officially supported list, for you and everyone who comes after. Contributions are genuinely welcome.</p>
          <div class="dbn-foot">
            <button class="dbn-gh" type="button" data-notice-contribute>${githubMark}Contribute on GitHub</button>
          </div>
        </div>
        <div class="dbn-actions">
          <button class="dbn-link" type="button" data-notice-hush>Don't show this again</button>
          <button class="dbn-go" type="button" data-notice-continue>Continue</button>
        </div>
      </div>`;
  }

  // Re-adopt the proposals still leased to this plugin so a reopened tab shows them
  // at once; renew right away so a near-expiry lease does not lapse before the timer.
  private async loadInflight(): Promise<void> {
    try {
      const gen = this.connGeneration;
      const active = this.activeGen;
      const lease = this.attachedGeneration;
      const inflight = await this.broker.inflight(this.connScopeKey());
      if (inflight === null) {
        return;
      }
      // A connection switch mid-fetch means these belong to the old database.
      if (gen !== this.connGeneration || active !== this.activeGen) {
        return;
      }
      for (const proposal of inflight) {
        this.claim(proposal);
      }
      if (lease === this.attachedGeneration) this.restoredQueue = true;
      if (inflight.length) {
        void this.renew();
      }
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
    }
  }

  // Derive our cached connection fields from a fresh snapshot. Shared by start()
  // and the connection-switch path so the two can never drift apart.
  private applyConnection(conn: ConnectionInfo): void {
    this.connectionName = conn.connectionName || conn.databaseName || "connection";
    this.databaseType = conn.databaseType;
    this.conn = {
      id: conn.id,
      connectionName: conn.connectionName,
      databaseType: conn.databaseType,
      databaseName: conn.databaseName,
      schema: conn.defaultSchema ?? null,
      readOnly: conn.readOnlyMode,
      ...(conn.hostKind ? { hostKind: conn.hostKind } : {}),
      ...(conn.profileId ? { profileId: conn.profileId } : {}),
    };
  }

  // The scoping identity sent to the broker: composite so a same-named connection
  // on a different engine/database never claims this one's queries, roster, or
  // activity. undefined pre-snapshot, so the header is omitted until we know it.
  private connScopeKey(): string | undefined {
    return this.conn ? connectionScopeKey(this.conn) : undefined;
  }

  // Read and opened under one connection: rows that arrive after a switch belong to no list.
  private async loadRows(id: string): Promise<HistResult> {
    const generation = this.connGeneration;
    const sealed = await this.broker.resultArchive(id, this.connScopeKey());
    if (!sealed) throw new Error("No kept rows");
    const result = await this.archive.open(sealed, id);
    if (generation !== this.connGeneration) throw new Error("Connection changed");
    return result;
  }

  // The newest decisions on this connection, as many as Recently resolved shows. Requests that
  // overlap coalesce into one more read, and a page that lands after a switch is dropped.
  private async refreshRecent(): Promise<void> {
    if (!this.polling) return;
    if (this.recentLoading) {
      this.recentAgain = true;
      return;
    }
    this.recentLoading = true;
    this.recentAt = Date.now();
    const generation = this.connGeneration;
    try {
      const limit = this.settingsStore.get().recentlyResolved;
      const page = await this.broker.activity(this.connScopeKey(), undefined, limit);
      if (!page || generation !== this.connGeneration) return;
      // An older broker ignores the limit and sends its full page.
      const entries = page.activity.slice(0, limit);
      // A decided entry never changes, so its id and state say whether the page did; an unchanged
      // one is neither mapped nor drawn again, so a tick every few seconds costs a request only.
      const signature = entries.map((e) => `${e.id}:${e.state}`).join(",");
      const changed = signature !== this.recentSig;
      if (changed) {
        this.recentSig = signature;
        const connection = this.connectionName || null;
        this.recent = entries.map((e) => ({
          ...auditItem(e, connection),
          sensitivity:
            entryFlags(e, null) ?? entryFlags(e, textSchema(e.sql, this.databaseType)) ?? undefined,
        }));
      }
      // A decision leaves the provisional list once the page lists it (unless this tab knows
      // more than the record), or once a full page reaches past it: it is no longer among the newest.
      const recorded = new Map(this.recent.map((i) => [i.id, i]));
      const full = this.recent.length >= limit;
      const oldest = this.recent.at(-1)?.resolvedAt ?? 0;
      const before = this.decided.length;
      this.decided = this.decided.filter((i) => {
        const record = recorded.get(i.id);
        return (!record || this.knowsMore(i, record)) && !(full && i.resolvedAt < oldest);
      });
      this.followRecorded();
      if (changed || this.decided.length !== before) this.renderQueueList();
    } catch {
      // The next tick tries again; the list keeps what it last showed.
    } finally {
      this.recentLoading = false;
      if (this.recentAgain) {
        this.recentAgain = false;
        void this.refreshRecent();
      }
    }
  }

  // What Recently resolved lists: the server's page, with this tab's own decisions it does not
  // show yet, or knows better, slotted in by time.
  private recentItems(): HistItem[] {
    const mine = new Map(this.decided.map((i) => [i.id, i]));
    const listed = this.recent.filter((r) => !this.knowsMore(mine.get(r.id), r));
    const ids = new Set(listed.map((i) => i.id));
    return [...this.decided.filter((i) => !ids.has(i.id)), ...listed]
      .sort((a, b) => b.resolvedAt - a.resolvedAt)
      .slice(0, this.settingsStore.get().recentlyResolved);
  }

  // The database answered this tab but the server never heard it: when the server can only say
  // the outcome is unknown, what this tab saw ("returned successfully", the engine's error) is
  // the better fact. Any other record of the request is the server's truth and wins.
  private knowsMore(mine: HistItem | undefined, record: HistItem): boolean {
    return (
      mine !== undefined &&
      this.unrecorded.has(mine) &&
      (mine.outcome === NOT_DELIVERED_NOTE || mine.outcome === "query failed") &&
      record.status === "failed" &&
      record.note === EXECUTION_UNKNOWN
    );
  }

  // An open outcome the server never acknowledged is this tab's own view: once the server's
  // record of that request shows up (a delivery that did land, an expiry), it replaces it, unless
  // this tab knows more. An acknowledged one already says what the server holds and keeps its grid.
  private followRecorded(): void {
    const sel = this.selection.queue;
    if (sel?.kind !== "hist" || !sel.item || !this.unrecorded.has(sel.item)) return;
    const recorded = this.recent.find((i) => i.id === sel.id);
    if (!recorded || this.knowsMore(sel.item, recorded)) return;
    sel.item = recorded;
    if (this.tab === "queue") this.renderSelection(true);
  }

  // No connectionChanged notification exists, so a switch is caught by re-reading
  // the host's connection: a postMessage round-trip in Beekeeper, throttled to ~5s on the tick
  // (a switch is rare) rather than paid every second.
  private maybeCheckConnection(): void {
    const now = Date.now();
    if (this.connCheckInFlight || now - this.lastConnCheck < CONN_CHECK_MS) {
      return;
    }
    this.lastConnCheck = now;
    this.connCheckInFlight = true;
    void this.checkConnection().finally(() => {
      this.connCheckInFlight = false;
    });
  }

  private async checkConnection(): Promise<boolean> {
    const generation = this.connGeneration;
    const active = this.activeGen;
    let conn: ConnectionInfo;
    try {
      conn = await host.connection.get();
    } catch {
      return false;
    }
    if (generation !== this.connGeneration || active !== this.activeGen) return false;
    // Detect a switch by the composite identity, not the display name alone: two
    // connections can share a name yet point at different engines/databases, and
    // those must not silently keep the prior scope, cards, or history.
    const nextKey = connectionScopeKey({
      connectionName: conn.connectionName,
      databaseType: conn.databaseType,
      databaseName: conn.databaseName,
      hostKind: conn.hostKind || undefined,
      profileId: conn.profileId || undefined,
    });
    // SAFETY-CRITICAL: also key the switch on Beekeeper's stable connection id, so an
    // armed mode never carries across two connections that share name+engine+database
    // but point at different hosts (the scope key alone cannot tell them apart).
    if (
      this.conn?.id === conn.id &&
      this.connScopeKey() === nextKey &&
      this.conn.schema === (conn.defaultSchema ?? null)
    ) {
      const flipped = this.conn.readOnly !== conn.readOnlyMode;
      this.applyConnection(conn);
      // Beekeeper's own read-only switch is not an identity change, but the layers, the card
      // gates and the agent's snapshot all read it.
      if (flipped) {
        this.renderConnLabel();
        this.renderQueue();
        void this.reportConnection();
      }
      return true;
    }
    this.applyConnection(conn);
    this.onConnectionSwitch();
    return false;
  }

  private onConnectionSwitch(): void {
    this.invitation?.dismiss();
    this.resetAuto("Connection changed");
    // SAFETY-CRITICAL: a card claimed under the old connection must not run against
    // the new database. Bump the generation (aborts an in-flight approve) and drop
    // the cards; the broker re-offers still-pending proposals.
    this.connGeneration++;
    this.cards.length = 0;
    this.denyDrafts.clear();
    // SAFETY-CRITICAL: the armed mode belongs to the old connection; a new database
    // must never inherit write/destructive. Drop any half-open arm dialog too.
    this.mode = "read";
    this.confirmModal.cancel();
    // The new database has a different schema; drop cached columns so the next
    // card's annotation cannot describe the old connection.
    this.annotator.clearCache();
    // History, activity, roster and what the Inbox shows are connection-scoped; reset so the
    // old one cannot leak in. The roster re-fetches on its own timer, Recently resolved once the
    // new connection's settings say how many it lists, and an open Audit Trail reloads.
    this.recent = [];
    this.recentSig = "";
    this.decided = [];
    this.resetInbox();
    if (this.tab === "audit") void this.activityView.open();
    this.roster = [];
    this.rosterSig = "";
    // The endpoint belongs to the old database; check the new one from scratch.
    this.resetCheck();
    // Settings are per connection; the overlay now shows a different scope, so close
    // it and reload (which re-syncs the header switches and the activity trigger).
    this.settingsView.close();
    this.hideDbNotice();
    this.renderConnLabel();
    this.renderModeSurfaces();
    void this.reportConnection();
    this.maybeCheckEndpoint();
    // Load the NEW connection's settings before reporting its schema, so schema access is
    // read from the connection the human is now on, never from the previous one's consent.
    void (async () => {
      await this.reloadSettings();
      await this.reportSchema();
    })();
    this.renderQueue();
    this.renderRoster();
    void this.maybeShowDbNotice();
  }

  private async reloadSettings(): Promise<void> {
    await this.settingsStore.load(this.connectionName);
    this.onSettingsChanged();
  }

  // The connection identity's display parts, shared by the header chip and the
  // audit-trail head. null pre-snapshot, when only the bare name is known.
  private connChipData(): { name: string; dialect: string; path: string } | null {
    const c = this.conn;
    if (!c) {
      return null;
    }
    // No schema: a proposal can target any of them, so the session's current schema
    // would describe the connection, not the queries this queue governs.
    return {
      name: c.connectionName || this.connectionName,
      dialect: engineFor(c.databaseType).dialect,
      path: c.databaseName?.trim() ?? "",
    };
  }

  // The connection context lives once, in the header: what database the whole
  // queue governs. Reads this.conn; falls back to the bare name pre-snapshot.
  private renderConnLabel(): void {
    const el = this.root.querySelector<HTMLSpanElement>("#conn");
    if (!el) {
      return;
    }
    const data = this.connChipData();
    el.dataset.link = this.conn ? dbLink(this.dbCheck()) : "";
    // The chip and its glyph are rebuilt only when the identity changes, and each popover
    // part only when its own content does, so a check landing every 15 s never drops the
    // keyboard focus or the hover.
    const chip = data
      ? `${connChipInner(data, true)}<span class="ro-pop" id="connPop" role="tooltip"><div class="db-slot"></div><div class="ro-layers"></div></span>`
      : this.connectionName
        ? escapeHtml(this.connectionName)
        : "";
    if (el !== this.connEl || chip !== this.connHtml) {
      el.innerHTML = chip;
      this.connEl = el;
      this.connHtml = chip;
      this.statusHtml = "";
      this.layersHtml = "";
      this.fitHead();
    }
    const engine = dbDisplayName(this.conn?.databaseType ?? "");
    el.querySelector(".chip-db")?.setAttribute("aria-label", dbLinkLabel(this.dbCheck(), engine));
    const slot = el.querySelector(".db-slot");
    const status = dbStatusHtml(this.dbCheck());
    if (slot && status !== this.statusHtml) {
      slot.innerHTML = status;
      this.statusHtml = status;
    }
    const layers = el.querySelector(".ro-layers");
    const rows = this.layerRows();
    if (layers && rows !== this.layersHtml) {
      const focused = [...layers.querySelectorAll(".ro-help")].indexOf(
        document.activeElement as Element,
      );
      layers.innerHTML = rows;
      this.layersHtml = rows;
      if (focused >= 0) {
        layers.querySelectorAll<HTMLElement>(".ro-help")[focused]?.focus();
      }
    }
    this.renderCheckTimes();
  }

  private dbCheck(): DbCheck {
    return {
      supported: hasProbe(this.conn?.databaseType ?? ""),
      checkedAt: this.checkedAt,
      failures: this.checkFailures,
      error: this.checkError,
    };
  }

  // The popover's lower part, under the last check. The Gatekeeper layer is read-only only
  // while the armed mode is "read".
  private layerRows(): string {
    const view = readOnlyView(this.mode === "read", this.conn?.readOnly ?? false, this.endpointRO);
    return (
      '<div class="ro-pop-head">Read-only layers</div>' +
      this.roRow("Gatekeeper", HELP_GATEKEEPER, view.gatekeeper.label, view.gatekeeper.state) +
      this.roRow("Beekeeper", HELP_BEEKEEPER, view.beekeeper.label, view.beekeeper.state) +
      this.roRow("Endpoint", HELP_ENDPOINT, view.endpoint.label, view.endpoint.state)
    );
  }

  // A layer row: name, a "?" help affordance revealing the explanation on hover and
  // keyboard focus (with an aria-label for screen readers), then the state chip.
  private roRow(name: string, help: string, label: string, state: LayerState): string {
    return `<div class="ro-row"><span class="ro-help" tabindex="0" role="button" aria-label="${escapeHtml(help)}">${helpCircleIcon}<span class="ro-tip" role="tooltip">${escapeHtml(help)}</span></span><span class="ro-name">${name}</span><span class="ro-state ${state}">${layerGlyph(state)}${label}</span></div>`;
  }

  // Hand the agent non-sensitive context (dialect, database, schema, read-only)
  // so it can target the right database; never host, user, or credentials.
  private async reportConnection(): Promise<void> {
    if (!this.conn) {
      return;
    }
    try {
      await this.broker.postConnection({ ...this.conn, mode: this.mode });
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
    }
  }

  // Push the structural schema for get_schema when the human has schema access on, or an
  // explicit "off" so a switched-away or opted-out connection never serves a stale schema.
  private async reportSchema(): Promise<void> {
    // Before the queue runs under a lease there is nothing to post to; attaching reports it.
    const generation = this.attachedGeneration;
    if (!this.conn || generation === undefined) {
      return;
    }
    const scope = this.connScopeKey() ?? "";
    const name = this.connectionName;
    const on = this.settingsStore.get().schemaAccess;
    const seq = ++this.schemaReportSeq;
    try {
      const payload = on
        ? await collectSchema(name, scope, this.conn.databaseType)
        : { connectionName: name, scope, access: false, tables: [], excludedSchemas: [] };
      // Re-validate after the slow collect: a switch, a toggle flip, a newer report or another
      // lease since must not post a wrong-database, unconsented or superseded schema.
      if (
        seq !== this.schemaReportSeq ||
        (this.connScopeKey() ?? "") !== scope ||
        this.settingsStore.get().schemaAccess !== on ||
        generation !== this.attachedGeneration
      ) {
        return;
      }
      await this.broker.postSchema(payload, generation);
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
    }
  }

  // A big schema re-collects with many host round-trips, so under DDL churn debounce it: one
  // re-collection after the burst settles, not one per tablesChanged.
  private scheduleSchemaReport(): void {
    if (this.schemaReportTimer !== undefined) {
      window.clearTimeout(this.schemaReportTimer);
    }
    this.schemaReportTimer = window.setTimeout(() => void this.reportSchema(), SCHEMA_DEBOUNCE_MS);
  }

  // Leaves checkInFlight alone: a call still pending belongs to the old connection and
  // releases the guard itself when it settles.
  private resetCheck(): void {
    this.endpointRO = null;
    this.serverVersion = null;
    this.checkedAt = 0;
    this.nextCheckAt = 0;
    this.checkFailures = 0;
    this.checkError = null;
  }

  // A Gatekeeper tab behind another Beekeeper tab still has a visible document (it follows
  // the window); a hidden iframe is expected to have no viewport, so size gates it too.
  private checkEligible(): boolean {
    return (
      this.polling &&
      this.paired &&
      document.visibilityState === "visible" &&
      window.innerHeight > 0
    );
  }

  private maybeCheckEndpoint(): void {
    if (
      this.checkInFlight ||
      Date.now() < this.nextCheckAt ||
      !this.checkEligible() ||
      !hasProbe(this.conn?.databaseType ?? "")
    ) {
      return;
    }
    void this.checkEndpoint();
  }

  // Runs through the host directly (not the approval gate); the outcome stays on the
  // class, never posted to the broker. A result for an older connection or tab ownership is
  // dropped and leaves the check due, so the next tick runs it for the current one.
  private async checkEndpoint(): Promise<void> {
    const gen = this.connGeneration;
    const active = this.activeGen;
    this.checkInFlight = true;
    let outcome: ProbeOutcome | null = null;
    try {
      // The host runs the probe on the engine it last reported, and the 5 s refresh may not
      // have seen a switch yet: re-read the connection so the probe fits the engine it lands on.
      if (!(await this.checkConnection()) || !this.checkEligible()) {
        return;
      }
      // A rejected probe is a failed check, as the shipped hosts report one.
      outcome = await host.connection
        .probeReadOnly()
        .catch((err: unknown) => ({ error: runErrorText(err) }));
    } finally {
      this.checkInFlight = false;
    }
    if (!outcome || gen !== this.connGeneration || active !== this.activeGen) {
      return;
    }
    this.checkedAt = Date.now();
    this.nextCheckAt = this.checkedAt + CHECK_MS;
    if ("error" in outcome) {
      this.checkFailures++;
      this.checkError = outcome.error;
    } else {
      const wasReadOnly = this.connectionReadOnly();
      this.checkFailures = 0;
      this.checkError = null;
      this.endpointRO = outcome.readOnly;
      if (outcome.version) this.serverVersion = outcome.version;
      // A failover can turn a replica into a primary or back, which moves the card gates.
      if (this.connectionReadOnly() !== wasReadOnly) {
        this.renderQueue();
      }
    }
    this.renderConnLabel();
  }

  private renderCheckTimes(): void {
    const age = this.root.querySelector<HTMLElement>("#conn .db-age");
    if (age) {
      age.textContent = relAge(this.checkedAt);
    }
    const next = this.root.querySelector<HTMLElement>("#conn .db-next");
    if (next) {
      next.textContent = nextCheckText(this.nextCheckAt, Date.now());
    }
  }

  // Recreated on every (re-)pair; clear the old handles so re-pairing does not
  // stack duplicate renew/tick intervals for the life of the tab.
  private startTimers(): void {
    if (this.renewTimer !== undefined) {
      window.clearInterval(this.renewTimer);
    }
    if (this.tickTimer !== undefined) {
      window.clearInterval(this.tickTimer);
    }
    if (this.schemaTimer !== undefined) {
      window.clearInterval(this.schemaTimer);
    }
    this.renewTimer = window.setInterval(() => void this.renew(), RENEW_MS);
    this.tickTimer = window.setInterval(() => this.tick(), TICK_MS);
    this.schemaTimer = window.setInterval(() => {
      if (this.settingsStore.get().schemaAccess) {
        void this.broker.touchSchema();
      }
    }, SCHEMA_HEARTBEAT_MS);
  }

  private renderPairing(errorMessage = ""): void {
    this.releaseShell();
    this.stopProbe();
    this.resetInbox();
    this.root.innerHTML = `
      <div class="standby">
        <div class="standby-card">
          <span class="standby-ico">${keyIcon}</span>
          <h1>Enter the pairing code</h1>
          <p>The first time your agent reaches for Gatekeeper, it points you to a page with a 6-digit
            code. Type it here to connect this tab to it.</p>
          <div class="pair-row">
            <input id="code" type="text" inputmode="numeric" maxlength="6" placeholder="000000"
              autocomplete="one-time-code" spellcheck="false" aria-label="Pairing code" />
            <button class="btn approve" id="pair-btn" type="button">Pair</button>
          </div>
          <div class="err">${escapeHtml(errorMessage)}</div>
          <button class="pair-link" id="pair-page" type="button">No code yet? Show me one</button>
        </div>
      </div>`;
    const input = this.root.querySelector<HTMLInputElement>("#code")!;
    const err = this.root.querySelector<HTMLElement>(".err")!;
    const save = async () => {
      const value = input.value.trim();
      if (!value) {
        return;
      }
      const attempt = this.activeGen;
      const outcome = await this.broker.exchange(value);
      if (attempt !== this.activeGen) return;
      if (!outcome.ok) {
        err.textContent = outcome.error;
        input.select();
        return;
      }
      // Pairing here cannot predate the invitation, even if the first storage write failed.
      void this.invitation?.skip();
      const gen = ++this.activeGen;
      this.resetAuto("Pairing changed");
      // Re-pairing is a fresh session; the armed mode never survives it.
      this.mode = "read";
      this.paired = await this.broker.paired();
      await this.settingsStore.load(this.connectionName);
      // Demoted while pairing (another tab took the slot): never start polling.
      if (gen !== this.activeGen) {
        return;
      }
      this.polling = true;
      this.resetCheck();
      this.renderShell();
      this.startQueue();
      this.maybeCheckEndpoint();
    };
    this.root
      .querySelector<HTMLButtonElement>("#pair-btn")!
      .addEventListener("click", () => void save());
    this.root
      .querySelector<HTMLButtonElement>("#pair-page")!
      .addEventListener("click", () => void this.broker.openPairingPage());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        void save();
      }
    });
    input.focus();
  }

  // The header reflects the live per-connection settings (the hints, Double confirmation), so it
  // is built here rather than as a static const.
  private headerHtml(): string {
    const s = this.settingsStore.get();
    return `
  <header class="bar">
    <span class="hive-wrap" aria-hidden="true"><span class="hive"></span></span>
    <span class="conn-chip" id="conn"></span>
    <span class="agent-link" id="agentLink">
      <span class="ag-ico" tabindex="0" role="img" aria-describedby="agentPop">${botIcon}${botOffIcon}</span>
      <span class="ro-pop ag-pop" id="agentPop" role="tooltip"><div class="ro-pop-head" aria-hidden="true">Gatekeeper server</div><div class="ag-slot"></div></span>
      <span class="sr-only" id="agentLive" aria-live="polite"></span>
    </span>
    <span class="bar-tail">
    <span class="armed" id="armed"></span>
    <span class="bar-right">
      <span class="sa-hint-wrap auto" id="autoHint" data-on="${this.autoEnabled}">
        <button class="sa-hint" type="button" data-auto-settings aria-label="Auto mode">${autoIcon}<span class="sa-dot"></span><span class="sa-check">${checkIcon}</span></button>
        ${autoPopHtml(this.evaluator)}
      </span>
      <span class="sa-hint-wrap" id="schemaHint" data-on="${s.schemaAccess}">
        <button class="sa-hint" type="button" data-schema-settings aria-label="${schemaAccessLabel(s.schemaAccess)}">
          ${schemaIcon}
          <span class="sa-dot"></span>
          <span class="sa-check">${checkIcon}</span>
        </button>
        <span class="sa-pop">
          <span class="sa-body sa-off">
            <span class="sa-pt">${schemaIcon}Schema access</span>
            <p>Without this, agents guess your table and column names. Turn it on so they read the real structure through <code class="tool">get_schema</code> and write sharper queries. <b>No row data is ever exposed.</b></p>
            <button class="sa-enable" type="button" data-schema-toggle>Enable Schema access</button>
          </span>
          <span class="sa-body sa-on">
            <span class="sa-pt">${schemaIcon}Schema access</span>
            <p>Agents now read your tables, columns, types and keys through <code class="tool">get_schema</code>, which is what makes their queries sharper. <b>No row data is ever exposed.</b></p>
            <button class="sa-enable tonal" type="button" data-schema-toggle>Disable Schema access</button>
          </span>
        </span>
      </span>
      <span id="accessCtl">${accessSelector(this.mode, this.confirmRow())}</span>
      <span class="dsep"></span>
      <button class="gear" id="settingsGear" type="button" aria-label="Settings" title="Settings" aria-haspopup="dialog">${gearIcon}</button>
    </span>
    </span>
  </header>`;
  }

  // Every render that replaces the root lets go of what the old shell held: the thumbs observing
  // its panes, an open confirm, Settings or notice, whose hold would outlive its nodes, and the
  // detail's grid, enlarged or not.
  private releaseShell(): void {
    this.invitation?.dismiss();
    this.uncueCard?.();
    this.uncueCard = undefined;
    for (const dispose of this.overlayScrolls) dispose();
    this.overlayScrolls = [];
    this.confirmModal.cancel();
    this.settingsView.close();
    this.hideDbNotice();
    this.exportDialog.close();
    this.detailView.close();
  }

  private renderShell(): void {
    // The fresh markup opens on the Queue with nothing selected, whatever the last shell showed.
    this.tab = "queue";
    // Its agents strip is empty: the roster must draw again even if it has not changed.
    this.rosterSig = "";
    this.resetInbox();
    this.stripObserver?.disconnect();
    this.headObserver?.disconnect();
    this.releaseShell();
    this.root.innerHTML = `
      <div class="gk">
        <div class="app-top">
          ${this.headerHtml()}
          <section class="agents-strip" id="roster" aria-label="Connected agents"></section>
        </div>
        <div class="inbox" id="inbox" data-show="list">
          <div class="inbox-panes">
          <section class="pane pane-list" aria-label="Queue and Audit Trail">
            <div class="pane-head">
              <div class="pane-tabs" role="tablist" aria-label="Lists">
                <button class="pane-tab" role="tab" type="button" id="tabQueue" data-tab="queue" aria-selected="true" aria-controls="listQueue">Queue<span class="n" id="queueCount"></span></button>
                <button class="pane-tab" role="tab" type="button" id="tabAudit" data-tab="audit" aria-selected="false" aria-controls="listAudit" tabindex="-1">${historyIcon}Audit Trail</button>
              </div>
              <span class="pane-actions" id="auditActions" hidden>${exportTriggerHtml()}</span>
            </div>
            <div class="ov-rail" aria-hidden="true"></div><div class="pane-body" id="listQueue" role="tabpanel" aria-labelledby="tabQueue"></div>
            <div class="ov-rail" aria-hidden="true"></div><div class="pane-body" id="listAudit" role="tabpanel" aria-labelledby="tabAudit" hidden></div>
          </section>
          <section class="pane pane-detail" aria-label="Selected">
            <div class="ov-rail" aria-hidden="true"></div><div class="pane-body" id="detailBody">
              <button class="detail-close pane-close" type="button" data-close-detail aria-label="Close details" title="Close details" hidden>${xIcon}</button>
              <button class="pane-back" type="button" data-back>${chevronLeft}Back to the list</button>
              <div class="pane-empty-host" id="paneEmpty"></div>
              <div class="queue" id="queue"></div>
              <div class="detail-host" id="detail" hidden></div>
            </div>
          </section>
          </div>
        </div>
        <footer class="status-bar">
          <button class="ver-dock" id="verDock" type="button" hidden></button>
          <div class="cta-cluster" id="ctaCluster">
            ${this.macShowcase}
            <button class="cta-fab star${this.starred ? "" : " twinkle"}" type="button" data-gh-star aria-label="Star Gatekeeper on GitHub">${starGlyph}<span class="cta-lbl">Star on GitHub</span></button>
            <button class="cta-fab fb" type="button" data-gh-feedback aria-label="Request a feature">${feedbackGlyph}<span class="cta-lbl">Request a feature</span></button>
          </div>
        </footer>
        <div class="detail results-overlay" id="results" hidden></div>
        <div class="detail settings-overlay" id="settings" hidden></div>
        <div class="detail export-overlay" id="export" hidden></div>
        <div class="detail confirm-overlay" id="confirm" hidden></div>
        <div class="detail db-notice-overlay" id="notice" hidden></div>
      </div>`;
    this.renderConnLabel();
    this.renderArmed();
    const strip = this.root.querySelector<HTMLElement>("#roster")!;
    strip.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-agents-more]")) {
        const pop = strip.querySelector<HTMLElement>("#agentsPop");
        this.setAgentsPopOpen(Boolean(pop?.hidden));
      }
    });
    // Remeasured on width changes, so the chips that fit follow the tab's size.
    this.stripObserver = new ResizeObserver(() => {
      this.layoutStrip();
      this.invitation?.layout();
    });
    this.stripObserver.observe(strip);
    this.headObserver = new ResizeObserver(() => this.fitHead());
    this.headObserver.observe(this.root.querySelector<HTMLElement>(".bar")!);
    this.overlayScrolls = [...this.root.querySelectorAll<HTMLElement>(".ov-rail")].map((rail) =>
      overlayScroll(rail.nextElementSibling as HTMLElement, rail),
    );
    const inbox = this.root.querySelector<HTMLElement>("#inbox")!;
    inbox.addEventListener("click", (e) => this.onInboxClick(e));
    inbox.addEventListener("keydown", (e) => this.onInboxKey(e));
    // The enlarged rows keep the Inbox's Copy and Export, and their own Close and Queue.
    this.root
      .querySelector<HTMLElement>("#results")!
      .addEventListener("click", (e) => this.onInboxClick(e));
    // The armed chip's X drops straight back to read-only (no confirm on a drop), and the focus
    // goes to the access button, the control that arms it again.
    this.root.querySelector<HTMLElement>("#armed")!.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-disarm]")) {
        this.applyMode("read");
        this.root.querySelector<HTMLElement>("#accessCtl [data-mode-trigger]")?.focus();
      }
    });
    this.root.querySelector<HTMLButtonElement>("#settingsGear")!.addEventListener("click", () => {
      this.closeModeMenus();
      this.settingsView.open();
    });
    this.root.querySelector<HTMLElement>("#schemaHint")?.addEventListener("click", async (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-schema-toggle]")) {
        await this.updateSetting("schemaAccess", !this.settingsStore.get().schemaAccess);
        const enabled = this.settingsStore.get().schemaAccess;
        this.root
          .querySelector<HTMLElement>(
            `#schemaHint .${enabled ? "sa-on" : "sa-off"} [data-schema-toggle]`,
          )
          ?.focus();
      } else if (target.closest("[data-schema-settings]")) {
        this.settingsView.open();
        this.root.querySelector<HTMLElement>('#settings [data-setting="schemaAccess"]')?.focus();
      }
    });
    this.root
      .querySelector<HTMLButtonElement>("#verDock")
      ?.addEventListener("click", () => this.openVersionSettings());
    this.renderVersion();
    this.root.querySelector<HTMLElement>("#ctaCluster")?.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-gh-star]")) {
        void this.markStarred();
        void host.openExternal({ url: REPO_URL });
      } else if (target.closest("[data-gh-feedback]")) {
        void host.openExternal({ url: ISSUES_URL });
      }
    });
    // The header's switches (the access menu's) are real inputs; persist on
    // toggle and re-sync surfaces.
    this.root.querySelector<HTMLElement>(".bar")!.addEventListener("change", (e) => {
      const input = (e.target as HTMLElement).closest<HTMLInputElement>("input[data-setting]");
      if (input) {
        void this.updateSetting(input.dataset.setting!, input.checked);
      }
    });
    const settings = this.root.querySelector<HTMLDivElement>("#settings")!;
    settings.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-gh-star]")) {
        void this.markStarred();
        void host.openExternal({ url: REPO_URL });
        return;
      }
      if (target.closest("[data-gh-feedback]")) {
        void host.openExternal({ url: ISSUES_URL });
        return;
      }
      if (target.closest("[data-releases]")) {
        void host.openExternal({ url: RELEASES_URL });
        return;
      }
      if (target.closest("[data-reset-settings]")) {
        this.confirmModal.open({
          tone: "destructive",
          heading: "Reset all settings?",
          body: "Every setting on this connection goes back to its default: detection, double confirmation, schema access, history and auto-stop. This can't be undone.",
          confirmLabel: "Reset to defaults",
          onConfirm: () => void this.resetSettings(),
        });
        return;
      }
      if (target === settings || target.closest("[data-close]")) {
        this.settingsView.close();
      }
    });
    const notice = this.root.querySelector<HTMLElement>("#notice")!;
    notice.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-notice-contribute]")) {
        void host.openExternal({ url: REPO_URL });
        return;
      }
      if (target.closest("[data-notice-hush]")) {
        const type = this.conn?.databaseType ?? "";
        if (type) {
          void host.storage.set({ key: dbNoticeKey(type), value: true });
        }
        this.hideDbNotice();
        return;
      }
      if (target.closest("[data-notice-continue]") || target === notice) {
        this.hideDbNotice();
      }
    });
    settings.addEventListener("change", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-setting]");
      if (el instanceof HTMLSelectElement) {
        void this.updateSetting(el.dataset.setting!, Number(el.value));
      } else if (el instanceof HTMLInputElement) {
        void this.updateSetting(el.dataset.setting!, el.checked);
      }
    });
    this.applyTab();
    this.renderQueue();
    this.renderRoster();
    this.renderSelection(true);
    // Rebuilt DOM has a blank glyph; force it back to the initial state (the guard in
    // setConnectionState would otherwise skip writing the new node).
    this.setConnectionState("connecting", true);
    const gk = this.root.querySelector(".gk");
    if (gk) {
      reveal([...gk.children].filter((c) => !(c as HTMLElement).hidden));
    }
  }

  // One delegate for both panes: lists, the selected card's actions, the detail's menus, the
  // Audit Trail's days and exports. Menus and copies come first so a click inside them never
  // also selects a row.
  private onInboxClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const copy = target.closest<HTMLElement>("[data-copy-sql]");
    if (copy) {
      void this.copySql(copy);
      return;
    }
    const opt = target.closest<HTMLElement>("[data-flyout-action]");
    if (opt) {
      this.closeFlyoutMenus();
      const fmt = opt.getAttribute("data-flyout-fmt")!;
      const action = opt.getAttribute("data-flyout-action");
      if (action === "export") {
        void this.detailView.exportResult(fmt as "csv" | "json");
      } else {
        void this.detailView.copyResult(fmt as "md");
      }
      return;
    }
    const trigger = target.closest<HTMLElement>("[data-flyout-trigger]");
    if (trigger) {
      this.toggleFlyoutMenu(trigger);
      return;
    }
    this.closeFlyoutMenus();
    if (target.closest("[data-result-zoom]")) {
      this.detailView.enlarge();
      return;
    }
    if (target.closest("[data-results-close]")) {
      this.detailView.shrink();
      return;
    }
    if (target.closest("[data-results-queue]")) {
      this.openQueue();
      return;
    }
    const tab = target.closest<HTMLElement>("[data-tab]");
    if (tab) {
      this.setTab(tab.dataset.tab as InboxTab);
      return;
    }
    const row = target.closest<HTMLElement>("[data-select]");
    if (row) {
      this.select({ kind: row.dataset.select as Selection["kind"], id: row.dataset.row! });
      return;
    }
    if (target.closest("[data-request-toggle]")) {
      this.detailView.toggleRequest();
      return;
    }
    if (target.closest("[data-close-detail]")) {
      this.closeSelection();
      return;
    }
    if (target.closest("[data-back]")) {
      this.showList();
      return;
    }
    const dayHead = target.closest<HTMLElement>("[data-day]");
    if (dayHead) {
      this.activityView.toggleDay(dayHead);
      return;
    }
    const monthHead = target.closest<HTMLElement>("[data-month]");
    if (monthHead) {
      this.activityView.toggleMonth(monthHead);
      return;
    }
    if (target.closest("[data-act-retry], [data-act-older]")) {
      void this.activityView.loadOlder();
      return;
    }
    const a = target.closest<HTMLElement>("[data-approve]");
    const r = target.closest<HTMLElement>("[data-reject]");
    const denyOpen = target.closest<HTMLElement>("[data-deny-open]");
    const deny = target.closest<HTMLElement>("[data-deny]");
    const stop = target.closest<HTMLElement>("[data-stop]");
    // The next request can replace these buttons under the pointer between clicks.
    if (e.detail > 1 && (a || r || deny)) return;
    if (stop) {
      const card = this.cards.find((c) => c.id === stop.getAttribute("data-stop"));
      if (card) this.requestStop(card, "operator");
    } else if (a) {
      void this.approve(a.getAttribute("data-approve")!);
    } else if (r) {
      void this.reject(r.getAttribute("data-reject")!);
    } else if (denyOpen) {
      this.openDeny(denyOpen.getAttribute("data-deny-open")!);
    } else if (deny) {
      this.confirmDeny(deny.getAttribute("data-deny")!);
    }
  }

  private onInboxKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement;
    const input = target.closest<HTMLElement>("[data-deny-input]");
    if (input) {
      const id = input.getAttribute("data-deny-input")!;
      if (e.key === "Enter") {
        e.preventDefault();
        this.confirmDeny(id);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeDeny(id);
      }
      return;
    }
    // The arrow keys move between the tabs; Enter or Space opens one, since opening the Audit
    // Trail fetches it and passing over it must not.
    const tab = target.closest<HTMLElement>("[data-tab]");
    if (tab && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const other = tab.dataset.tab === "queue" ? "audit" : "queue";
      this.root.querySelector<HTMLElement>(`[data-tab="${other}"]`)?.focus();
    }
  }

  private setTab(tab: InboxTab): void {
    if (tab === this.tab) {
      return;
    }
    this.tab = tab;
    this.applyTab();
    // Fresh on every open, as before: decisions taken since then must show.
    if (tab === "audit") {
      void this.activityView.open();
    } else {
      this.exportDialog.close();
      this.activityView.close();
      void this.refreshRecent();
    }
    this.renderSelection(true);
  }

  private applyTab(): void {
    for (const el of this.root.querySelectorAll<HTMLElement>("[data-tab]")) {
      const on = el.dataset.tab === this.tab;
      el.setAttribute("aria-selected", String(on));
      el.tabIndex = on ? 0 : -1;
    }
    const queue = this.root.querySelector<HTMLElement>("#listQueue");
    const audit = this.root.querySelector<HTMLElement>("#listAudit");
    if (queue) queue.hidden = this.tab !== "queue";
    if (audit) audit.hidden = this.tab !== "audit";
    this.applyAuditActions();
  }

  // The export shows on the Audit Trail tab unless the trail has loaded and holds nothing; while
  // the first page loads, or after it failed, there may well be something to export.
  private applyAuditActions(): void {
    const actions = this.root.querySelector<HTMLElement>("#auditActions");
    if (actions) actions.hidden = this.tab !== "audit" || this.activityView.isEmpty();
  }

  // The Audit Trail opens on the first decision it lists, with no selection of its own yet. It
  // takes neither the focus nor, in a narrow tab, the place of the list.
  private openNewestAudit(): void {
    if (this.tab !== "audit" || this.selection.audit) return;
    const row = this.root.querySelector<HTMLElement>('#listAudit [data-select="audit"]');
    const entry = this.activityView.entry(row?.dataset.row ?? "") ?? this.activityView.newest();
    if (entry) {
      this.selection.audit = {
        kind: "audit",
        id: entry.id,
        item: auditItem(entry, this.connectionName || null),
      };
      row?.setAttribute("aria-current", "true");
    }
    this.renderSelection(true);
  }

  // `moveFocus` false: a selection the human did not make by hand leaves their focus where it is.
  private select(next: Selection, moveFocus = true): void {
    if (next.kind === "audit") {
      const entry = this.activityView.entry(next.id);
      if (!entry) return;
      next.item = auditItem(entry, this.connectionName || null);
    }
    if (next.kind === "hist") {
      const item = this.recentItems().find((i) => i.id === next.id);
      if (!item) return;
      next.item = item;
    }
    this.selection[this.tab] = next;
    for (const row of this.root.querySelectorAll<HTMLElement>(
      `#${this.tab === "queue" ? "listQueue" : "listAudit"} [data-row]`,
    )) {
      row.setAttribute("aria-current", String(row.dataset.row === next.id));
    }
    // Shown before it renders: the grid sizes itself from the visible pane.
    this.root.querySelector("#inbox")?.setAttribute("data-show", "detail");
    this.renderSelection(true);
    // Narrow: the list just hid under the focused row, so Back takes the focus.
    if (moveFocus && this.root.querySelector<HTMLElement>(".pane-list")?.offsetParent === null) {
      this.root.querySelector<HTMLElement>("[data-back]")?.focus({ preventScroll: true });
    }
  }

  // An Escape meant for the Inbox: from inside it, or from nowhere (a clicked control that went
  // away leaves the focus on the body), never from a field that keeps its own.
  private inInbox(e: KeyboardEvent): boolean {
    const target = e.target as HTMLElement | null;
    return (
      (target === target?.ownerDocument?.body || Boolean(target?.closest?.("#inbox"))) &&
      !target?.closest("input, textarea, select, [contenteditable]")
    );
  }

  // Back to nothing open in the Queue. Only the view changes: the request stays queued, running
  // or decided, the other tab keeps its own selection, and the focus returns to the row.
  private closeSelection(): void {
    const id = this.selection[this.tab]?.id;
    if (!id || this.tab !== "queue") return;
    this.selection[this.tab] = null;
    // A later narrow layout must open on the list, not on a pane with nothing in it.
    this.root.querySelector("#inbox")?.setAttribute("data-show", "list");
    const list = this.tab === "queue" ? "#listQueue" : "#listAudit";
    for (const row of this.root.querySelectorAll<HTMLElement>(`${list} [data-row]`)) {
      row.setAttribute("aria-current", "false");
    }
    this.renderSelection(true);
    const row = this.root.querySelector<HTMLElement>(`${list} [data-row="${CSS.escape(id)}"]`);
    if (row?.offsetParent) row.focus({ preventScroll: true });
    else this.focusOpenTab();
  }

  // Narrow tab: the list and the selection take turns; Back returns to the row it left, or to
  // the open tab when that row is gone or folded away.
  private showList(): void {
    this.root.querySelector("#inbox")?.setAttribute("data-show", "list");
    this.focusSelectedRow();
  }

  // The open item's row, or the open tab when that row is gone or folded away; Back while the
  // list sits hidden behind the item in a narrow tab.
  private focusSelectedRow(): void {
    if (this.root.querySelector<HTMLElement>(".pane-list")?.offsetParent === null) {
      this.root.querySelector<HTMLElement>("[data-back]")?.focus({ preventScroll: true });
      return;
    }
    const id = this.selection[this.tab]?.id;
    const list = this.tab === "queue" ? "#listQueue" : "#listAudit";
    const row = id
      ? this.root.querySelector<HTMLElement>(`${list} [data-row="${CSS.escape(id)}"]`)
      : null;
    if (row?.offsetParent) row.focus({ preventScroll: true });
    else this.focusOpenTab();
  }

  // A rebuild that took the focused control with it (Approve, Stop, a sent reason, rows enlarged
  // over the tab) hands the focus to the open row, so the keyboard keeps its place and Escape
  // still reaches the Inbox.
  private renderSelection(force = false): void {
    const holds = () =>
      Boolean(
        this.root.querySelector("#detailBody")?.contains(document.activeElement) ||
          this.root.querySelector("#results:not([hidden])")?.contains(document.activeElement),
      );
    const focused = holds();
    this.paintSelection(force);
    if (focused && !holds()) this.focusSelectedRow();
  }

  // From the enlarged rows to what waits: the Queue tab and its list, its selection kept.
  private openQueue(): void {
    this.detailView.shrink(false);
    this.setTab("queue");
    this.root.querySelector("#inbox")?.setAttribute("data-show", "list");
    this.root.querySelector<HTMLElement>("#tabQueue")?.focus({ preventScroll: true });
  }

  // The right pane shows exactly the current selection. A decided request reopens only when
  // the selection changed (`force`), never on a poll, so its grid keeps its sort and page.
  private paintSelection(force = false): void {
    if (this.tab !== "queue" || this.selection.queue || this.cards.length)
      this.invitation?.dismiss();
    this.uncueCard?.();
    this.uncueCard = undefined;
    const sel = this.selection[this.tab];
    // The close control shows only while something is open in the Queue; the Audit Trail always
    // has its newest decision open, or its empty state.
    const close = this.root.querySelector<HTMLElement>("[data-close-detail]");
    if (close) close.hidden = !sel || this.tab !== "queue";
    const queue = this.root.querySelector<HTMLElement>("#queue");
    const empty = this.root.querySelector<HTMLElement>("#paneEmpty");
    if (!queue || !empty) {
      return;
    }
    if (sel?.kind === "card") {
      const card = this.cards.find((c) => c.id === sel.id);
      if (!card) {
        this.selection[this.tab] = null;
        this.paintSelection(true);
        return;
      }
      this.detailView.close();
      empty.innerHTML = "";
      this.renderSelectedCard(card);
      return;
    }
    if (queue.childElementCount) {
      this.captureDenyDrafts(queue);
      queue.innerHTML = "";
    }
    const item = sel?.item;
    if (item) {
      empty.innerHTML = "";
      if (force || this.detailView.showing() !== item.id) {
        this.detailView.open(item, sel?.kind === "hist" ? "live" : "text");
      }
      return;
    }
    this.detailView.close();
    this.breatheLoop?.stop();
    this.breatheLoop = undefined;
    const waiting = this.cards.filter((c) => c.state === "ready").length;
    empty.innerHTML = paneEmptyHtml(waiting, this.tab, {
      agents: this.liveAgents,
      active: this.agentsActive,
      auditEmpty: this.activityView.isEmpty(),
      connection: this.connectionName,
    });
    const mark = empty.querySelector(".waiting-mark");
    if (mark) this.breatheLoop = pulse(mark);
  }

  private renderSelectedCard(card: Card): void {
    const queue = this.root.querySelector<HTMLElement>("#queue");
    if (!queue) {
      return;
    }
    // A rebuild must carry an open deny form's typed text and focus across.
    const focusedDeny = this.captureDenyDrafts(queue);
    const focusedSql =
      queue.querySelector<HTMLElement>("[data-card]:has(.sql:focus)")?.dataset.card === card.id;
    const who = card.session?.project?.trim() || card.session?.harness?.trim() || card.sessionId;
    const task = card.session?.sessionLabel?.trim();
    queue.innerHTML = `<div class="pd-who">${agentBadge(card.session?.harness?.trim() || null)}<span class="pd-name">${escapeHtml(who)}</span>${task ? `<span class="pd-task" title="${escapeHtml(capitalize(task))}">${escapeHtml(capitalize(task))}</span>` : ""}</div>${cardHtml(card, this.databaseType, this.denyDrafts, this.mode, this.connectionReadOnly(), this.settingsStore.get().confirmWrites)}`;
    const frame = queue.querySelector<HTMLElement>(".sql-frame");
    const box = queue.querySelector<HTMLElement>(".sql");
    const bar = queue.querySelector<HTMLElement>(".dbar");
    const pane = queue.parentElement;
    if (card.state === "ready" && box && bar && pane) {
      const note = frame && bar.querySelector<HTMLElement>(".nb-msg");
      if (focusedSql && frame) {
        box.tabIndex = 0;
        box.focus({ preventScroll: true });
      }
      this.uncueCard = overflowCue(
        frame,
        box,
        () => {
          card.endSeen = true;
          if (!note) return;
          // Request changes can replace the button while the person is reading.
          const approve = bar.querySelector<HTMLButtonElement>("[data-approve]");
          if (approve) approve.disabled = false;
          approve?.removeAttribute("aria-describedby");
          note.style.visibility = "hidden";
        },
        { pane, bar, note, request: card },
      );
    }
    if (focusedDeny) {
      const input = queue.querySelector<HTMLInputElement>(`[data-deny-input="${focusedDeny}"]`);
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    }
  }

  // Saves every open deny form's text before its markup goes; returns the focused one.
  private captureDenyDrafts(host: HTMLElement): string | null {
    let focused: string | null = null;
    for (const input of host.querySelectorAll<HTMLInputElement>(".deny-reason")) {
      const id = input.getAttribute("data-deny-input");
      if (id) {
        this.denyDrafts.set(id, input.value);
        if (input === document.activeElement) focused = id;
      }
    }
    return focused;
  }

  // Connection switch, demotion and re-pair: nothing from before stays open.
  private resetInbox(): void {
    this.selection.queue = null;
    this.selection.audit = null;
    this.exportDialog.close();
    this.activityView.reset();
    this.detailView.close();
    this.root.querySelector("#inbox")?.setAttribute("data-show", "list");
  }

  private setAgentsPopOpen(open: boolean): boolean {
    const pop = this.root.querySelector<HTMLElement>("#agentsPop");
    const more = this.root.querySelector<HTMLElement>("[data-agents-more]");
    if (!pop || pop.hidden === !open) {
      return false;
    }
    pop.hidden = !open;
    more?.setAttribute("aria-expanded", String(open));
    return true;
  }

  // In a narrow tab the server glyph stays beside the connection chip when hiding the chip's
  // dialect tag alone makes room for it; otherwise the tag stays and the glyph wraps as before.
  // No container query can tell, so it is measured: the exception DESIGN.md records (Shell).
  private fitHead(): void {
    const bar = this.root.querySelector<HTMLElement>(".bar");
    const chip = this.root.querySelector<HTMLElement>("#conn");
    const glyph = this.root.querySelector<HTMLElement>("#agentLink .ag-ico");
    if (!bar || !chip || !glyph) {
      return;
    }
    bar.removeAttribute("data-tight");
    const dropped = () => glyph.getBoundingClientRect().top >= chip.getBoundingClientRect().bottom;
    if (!chip.querySelector(".badge") || !dropped()) {
      return;
    }
    bar.setAttribute("data-tight", "");
    if (dropped()) {
      bar.removeAttribute("data-tight");
    }
  }

  // Hides the chips past the strip's end and counts them on "+N more", which stays visible
  // itself: its own width is reserved before any chip is measured.
  private layoutStrip(): void {
    const box = this.root.querySelector<HTMLElement>("#roster .chips");
    const more = this.root.querySelector<HTMLElement>("#roster [data-agents-more]");
    if (!box || !more) {
      return;
    }
    const focused = document.activeElement === more;
    const chips = [...box.children] as HTMLElement[];
    for (const c of chips) c.hidden = false;
    more.hidden = true;
    if (box.scrollWidth > box.clientWidth) {
      more.textContent = `+${chips.length} more`;
      more.hidden = false;
      const limit = box.getBoundingClientRect().right;
      let hidden = 0;
      for (const c of chips) {
        if (c.getBoundingClientRect().right > limit + 0.5) {
          c.hidden = true;
          hidden++;
        }
      }
      more.textContent = `+${hidden} more`;
    }
    if (focused && more.hidden) this.refocusStrip();
  }

  // A keyboard user keeps "+N more" across a rebuild, or lands on the open tab once it goes.
  private refocusStrip(): void {
    const more = this.root.querySelector<HTMLElement>("#roster [data-agents-more]");
    if (more && !more.hidden) more.focus({ preventScroll: true });
    else this.focusOpenTab();
  }

  private focusOpenTab(): void {
    this.root
      .querySelector<HTMLElement>('[data-tab][aria-selected="true"]')
      ?.focus({ preventScroll: true });
  }

  // Updated in place, never rebuilt, so the live node stays mounted and the glyph keeps the
  // keyboard focus.
  private setConnectionState(state: ConnectionState, force = false): void {
    if (!force && this.connectionState === state) {
      return;
    }
    this.connectionState = state;
    const el = this.root.querySelector<HTMLElement>("#agentLink");
    if (el) {
      const label = agentLinkLabel(state);
      el.dataset.state = state;
      el.querySelector(".ag-ico")?.setAttribute("aria-label", label);
      const live = el.querySelector("#agentLive");
      if (live) {
        live.textContent = label;
      }
      const slot = el.querySelector(".ag-slot");
      if (slot) {
        slot.innerHTML = agentLinkStatusHtml(state);
      }
    }
    this.renderAgentLinkTimes();
  }

  private renderAgentLinkTimes(): void {
    const el = this.root.querySelector<HTMLElement>("#agentLink");
    if (!el) {
      return;
    }
    const age = el.querySelector(".db-age");
    if (age) {
      age.textContent = agentLinkAge(this.connectionState, this.brokerAnsweredAt, Date.now());
    }
    this.placeAgentPop();
  }

  // Escape hides the open server popover. A hovered database glyph wins over it (the CSS shows
  // one status popover at a time), and then this Escape is not the server popover's.
  private dismissAgentPop(): boolean {
    const link = this.root.querySelector<HTMLElement>("#agentLink");
    if (
      !link ||
      link.hasAttribute("data-dismissed") ||
      this.root.querySelector("#conn .chip-db:hover, #connPop:hover") ||
      !link.querySelector(".ag-ico:hover, .ag-pop:hover, .ag-ico:focus-visible")
    ) {
      return false;
    }
    link.toggleAttribute("data-dismissed", true);
    return true;
  }

  // A legend entry's names hide on Escape with the focus kept on the entry, as the server popover.
  private dismissLegendPop(): boolean {
    const slot = this.root.querySelector(
      ".lg-slot:is(:hover, :focus-within):not([data-dismissed])",
    );
    return slot ? slot.toggleAttribute("data-dismissed", true) : false;
  }

  // A popover Escape hid stays hidden until its glyph is entered again from outside,
  // by the pointer or the focus, whatever else still holds it open.
  private enterPopGlyph(e: MouseEvent | FocusEvent): void {
    const glyph = (e.target as Element | null)?.closest?.(".ag-ico, .lg-slot");
    if (!glyph || glyph.contains(e.relatedTarget as Node | null)) {
      return;
    }
    glyph.closest("[data-dismissed]")?.removeAttribute("data-dismissed");
    this.placeAgentPop();
    if (glyph.matches(".lg-slot")) placeLegendPop(glyph);
  }

  // The server popover hangs under its glyph at every width, slid only as far as the header's
  // edges require. Measured on entry and on every tick, so a resize with the focus kept on the
  // glyph is corrected within a second; a geometry fix only, nothing is rebuilt.
  private placeAgentPop(): void {
    const link = this.root.querySelector("#agentLink");
    const glyph = this.root.querySelector(".ag-ico");
    const pop = this.root.querySelector<HTMLElement>("#agentPop");
    const bar = this.root.querySelector(".bar");
    if (!link || !glyph || !pop || !bar) {
      return;
    }
    const { x, pointer } = agentPopPlacement(
      glyph.getBoundingClientRect(),
      bar.getBoundingClientRect(),
      pop.offsetWidth,
      link.getBoundingClientRect().left,
    );
    pop.style.setProperty("--pop-x", `${x}px`);
    pop.style.setProperty("--pointer-x", `${pointer}px`);
  }

  // A flyout format menu (audit export, result copy/export) opens/closes like the mode
  // menus: one at a time, the trigger toggles, a click elsewhere dismisses.
  private toggleFlyoutMenu(trigger: HTMLElement): void {
    const menu = trigger.parentElement?.querySelector<HTMLElement>("[data-flyout-menu]");
    if (!menu) {
      return;
    }
    const open = menu.hidden;
    this.closeFlyoutMenus();
    if (open) {
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
    }
  }

  private closeFlyoutMenus(): boolean {
    let closed = false;
    for (const menu of this.root.querySelectorAll<HTMLElement>("[data-flyout-menu]")) {
      if (!menu.hidden) {
        menu.hidden = true;
        closed = true;
      }
    }
    for (const trigger of this.root.querySelectorAll<HTMLElement>("[data-flyout-trigger]")) {
      trigger.setAttribute("aria-expanded", "false");
    }
    return closed;
  }

  // Show one mode menu at a time, closing any other first. Opened from the keyboard, the focus
  // lands on the armed mode's item.
  private toggleModeMenu(trigger: HTMLElement, onItems = false): void {
    const menu = trigger.parentElement?.querySelector<HTMLElement>("[data-mode-menu]");
    if (!menu) {
      return;
    }
    const open = menu.hidden;
    this.closeModeMenus();
    if (open) {
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      if (onItems) this.focusModeItem(menu, "");
    }
  }

  // A menu closed with the focus inside it hands the focus to its trigger, never to the page.
  private closeModeMenu(menu: HTMLElement, restoreFocus: boolean): void {
    const trigger = menu.parentElement?.querySelector<HTMLElement>("[data-mode-trigger]");
    const inside = menu.contains(document.activeElement);
    menu.hidden = true;
    trigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus && inside) trigger?.focus({ preventScroll: true });
  }

  // Close every open mode menu; returns whether one was actually open.
  private closeModeMenus(): boolean {
    let closed = false;
    for (const menu of this.root.querySelectorAll<HTMLElement>("[data-mode-menu]")) {
      if (!menu.hidden) {
        this.closeModeMenu(menu, true);
        closed = true;
      }
    }
    return closed;
  }

  // From outside the items (the trigger), the checked item; among them, the key's move, wrapping.
  private focusModeItem(menu: HTMLElement, key: string): void {
    const items = [...menu.querySelectorAll<HTMLElement>("[data-mode-opt]")];
    const from = items.indexOf(document.activeElement as HTMLElement);
    const checked = Math.max(
      items.findIndex((el) => el.getAttribute("aria-checked") === "true"),
      0,
    );
    const at =
      key === "Home"
        ? 0
        : key === "End"
          ? items.length - 1
          : from < 0
            ? checked
            : (from + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[at]?.focus({ preventScroll: true });
  }

  // Arrows open a mode menu from its trigger and move between its items; Enter and Space are
  // the buttons' own, Escape is the app's Escape chain.
  private onModeKey(e: KeyboardEvent): void {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const target = e.target as HTMLElement | null;
    const trigger = target?.closest?.<HTMLElement>("[data-mode-trigger]");
    if (trigger) {
      const menu = trigger.parentElement?.querySelector<HTMLElement>("[data-mode-menu]");
      if (!menu || e.key === "Home" || e.key === "End") return;
      e.preventDefault();
      if (menu.hidden) this.toggleModeMenu(trigger, true);
      else this.focusModeItem(menu, "");
      return;
    }
    const menu = target?.closest?.<HTMLElement>("[data-mode-menu]");
    if (!menu || !target?.closest("[data-mode-opt]")) return;
    e.preventDefault();
    this.focusModeItem(menu, e.key);
  }

  private async updateSetting(key: string, value: boolean | number): Promise<void> {
    await this.settingsStore.set({ [key]: value });
    this.onSettingsChanged();
    // Turning schema access on/off must push (or clear) the schema right away.
    if (key === "schemaAccess") {
      void this.reportSchema();
    }
  }

  private renderAuto(): void {
    const focused = document.activeElement as HTMLElement | null;
    const on = String(this.autoEnabled);
    for (const el of this.root.querySelectorAll<HTMLElement>("#autoHint, #autoSettings")) {
      el.dataset.on = on;
    }
    const toggle = this.root.querySelector<HTMLInputElement>("#autoSettings [data-auto-toggle]");
    if (toggle) toggle.checked = this.autoEnabled;
    // Only the chips: the mode controls do not depend on Auto mode, and rebuilding them would
    // replace the control an open arm confirm hands the focus back to.
    this.renderArmed();
    // The popover button that just flipped is now hidden, so hand focus to its counterpart.
    if (focused?.closest("#autoHint [data-auto-toggle]")) {
      this.root
        .querySelector<HTMLElement>(
          `#autoHint .${this.autoEnabled ? "sa-on" : "sa-off"} [data-auto-toggle]`,
        )
        ?.focus();
    }
  }

  private openAutoSettings(): void {
    this.settingsView.open();
    const section = this.root.querySelector<HTMLElement>("#autoSettings");
    section?.scrollIntoView({ block: "center" });
    section
      ?.querySelector<HTMLElement>("[data-evaluator-open], [data-auto-toggle]")
      ?.focus({ preventScroll: true });
  }

  private versionInputs(): [BuildIdentity, BuildIdentity | null, string | null] {
    return [__GK_BUILD__, this.serverIdentity, this.latestRelease];
  }

  private versionStatus(): VersionStatus {
    return versionStatus(...this.versionInputs());
  }

  private setServerHeader(raw: string | null): void {
    if (raw === this.serverHeader) return;
    this.serverHeader = raw;
    this.serverIdentity = parseServerIdentity(raw);
    this.renderVersion();
  }

  // Touches only the corner indicator and the Version group, so an open Settings keeps
  // whatever else is being edited.
  private renderVersion(): void {
    const status = this.versionStatus();
    const dock = this.root.querySelector<HTMLButtonElement>("#verDock");
    if (dock) {
      const { cls, html } = versionDockHtml(status.dock);
      const title = versionDockTitle(__GK_BUILD__, this.serverIdentity, status.dock);
      dock.className = `ver-dock${cls ? ` ${cls}` : ""}`;
      dock.innerHTML = html;
      dock.title = title;
      dock.setAttribute("aria-label", `${title}. Open version settings.`);
      dock.hidden = this.serverHeader === undefined;
    }
    const group = this.root.querySelector<HTMLElement>("#settings:not([hidden]) #versionSettings");
    if (group) group.innerHTML = versionGroupHtml(status);
  }

  // Once per plugin start, and never from a dev build: Vite reloads would otherwise spend
  // GitHub's anonymous rate limit, and a dev build gets no update advice anyway.
  private async checkLatestRelease(): Promise<void> {
    if (this.latestChecked || __GK_BUILD__.dev) return;
    this.latestChecked = true;
    this.latestRelease = await fetchLatestRelease();
    this.renderVersion();
  }

  private openVersionSettings(): void {
    this.settingsView.open();
    const section = this.root.querySelector<HTMLElement>("#versionSettings");
    section?.scrollIntoView({ block: "center" });
    section?.focus({ preventScroll: true });
  }

  // Only the read this cuts off is tried again, unlabelled meanwhile: one already handed back stays
  // the person's. The evaluator is freed now, since the cut-off attempt may never settle.
  private holdAuto(): void {
    this.holdGeneration++;
    const cut = this.autoCard;
    if (cut && !this.autoAbort?.signal.aborted) {
      cut.autoAttempt = undefined;
      if (cut.autoStatus === AUTO_EVALUATING) cut.autoStatus = undefined;
    }
    this.autoAbort?.abort();
    this.autoBusy = false;
    this.autoCard = undefined;
    if (cut) this.renderQueue(cut.id);
  }

  private autoHeld(): boolean {
    return this.cards.some((c) => c.holdsAuto);
  }

  private resetAuto(reason: string): void {
    this.autoEnabled = false;
    this.autoGeneration++;
    this.autoAbort?.abort();
    this.autoKey = "";
    this.autoRule = undefined;
    this.autoSlot = undefined;
    this.autoDeferred.clear();
    for (const card of this.cards) {
      // Reset authority without overwriting an already established review reason.
      if (card.autoStatus === AUTO_EVALUATING && !card.evaluation) {
        card.autoStatus = `Needs review: ${reason === "Auto mode disabled" ? "Auto mode disabled while evaluating" : reason}`;
      }
    }
    this.renderAuto();
    this.renderQueue();
  }

  private async toggleAuto(toggle: HTMLElement): Promise<void> {
    if (this.autoEnabled || (toggle instanceof HTMLInputElement && !toggle.checked)) {
      const fromMarker = toggle.closest("#armed");
      // The armed mode is the human's own and stays as it is.
      this.resetAuto("Auto mode disabled");
      // The broker hears of it now, so what Auto mode was holding rings without waiting.
      this.pokePoll();
      if (fromMarker) this.root.querySelector<HTMLElement>("#autoHint .sa-hint")?.focus();
      return;
    }
    // One check at a time per control, and the control shows it is working meanwhile.
    if (toggle.getAttribute("aria-busy") === "true") return;
    // What is still missing is fixed on the evaluator page, which opens on it without a word:
    // the evaluator line already says what it needs.
    const settings = this.evaluator;
    const missing = settings ? firstMissing(settings) : "evProvider";
    if (!settings || missing) {
      this.openEvaluator(missing ? fieldId(missing) : "evProvider");
      return;
    }
    const body = toggle.closest<HTMLElement>(".auto-body");
    // Captured before the first await, so a disable or a switch of connection meanwhile wins.
    // Arming a mode does not: an automatic approval stays a read whatever is armed.
    const generation = ++this.autoGeneration;
    const connection = this.connGeneration;
    const active = this.activeGen;
    const message = body?.querySelector<HTMLElement>("[data-auto-message]");
    const fail = (text: string): void => {
      if (message) {
        message.textContent = text;
        message.dataset.tone = "";
      }
      if (toggle instanceof HTMLInputElement) toggle.checked = false;
    };
    const stale = () =>
      generation !== this.autoGeneration ||
      connection !== this.connGeneration ||
      active !== this.activeGen ||
      settings !== this.evaluator;
    // Frozen now: the evaluation and its approval are judged against this very choice.
    const rule = activeEvaluator(settings);
    const slot = keySlot(settings);
    if (!rule || !slot) {
      this.openEvaluator(fieldId(firstMissing(settings) ?? "evProvider"));
      return;
    }
    if (message) {
      message.textContent = toggle instanceof HTMLInputElement ? "Checking the connection…" : "";
      message.dataset.tone = "busy";
    }
    toggle.setAttribute("aria-busy", "true");
    try {
      // A key still being typed is saved first, so activation reads the one on screen.
      const flushed = await this.flushKey(slot);
      if (stale()) return;
      if (flushed === "invalid") {
        this.openEvaluator("autoKey", "This API key is not valid.");
        return;
      }
      if (flushed === "failed") {
        fail("The key could not be saved to encrypted storage.");
        return;
      }
      const key = (await host.storage.get<string>({ key: slot, secret: true })) || "";
      if (stale()) return;
      if (keyRequired(settings) && !key) {
        this.openEvaluator("autoKey");
        return;
      }
      if (key && !API_KEY_FORMAT.test(key)) {
        this.openEvaluator("autoKey", "This API key is not valid.");
        return;
      }
      const verdict = await this.broker.checkEvaluator(rule.config, key);
      if (stale()) return;
      if (verdict === "invalid") {
        this.openEvaluator("autoKey", "The evaluator refused this API key.");
        return;
      }
      if (verdict === "model-missing") {
        this.openEvaluator("evModel", `${rule.config.model} is not available with these settings.`);
        return;
      }
      if (verdict === "outdated") {
        fail(VERSION_MISMATCH);
        return;
      }
      if (verdict === "unavailable") {
        fail("The evaluator could not be reached. Try again.");
        return;
      }
      if (!(await this.checkConnection())) {
        fail("The connection could not be verified. Try again.");
        return;
      }
      if (stale()) return;
      // Auto-deny reads this connection's preferences when a card arrives and decides only then:
      // enabled before they load, Auto mode could run a heavy read auto-deny should have rejected.
      if (!this.settingsStore.loadedForConnection(this.connectionName)) {
        fail("This connection's settings are still loading. Try again.");
        return;
      }
      this.autoKey = key;
      this.autoRule = rule;
      this.autoSlot = slot;
      this.autoDeferred = new Set(this.cards.map((c) => c.id));
      this.autoEnabled = true;
      this.renderAuto();
      // The broker hears of it now, so a read submitted next waits for Auto mode.
      this.pokePoll();
      await this.reportConnection();
      void this.evaluateNext();
    } catch {
      fail("Auto mode could not be enabled. Check the key, encrypted storage and connection.");
    } finally {
      toggle.removeAttribute("aria-busy");
      if (message?.dataset.tone === "busy") message.textContent = "";
    }
  }

  // Saved as typed, into the slot of the destination it was typed for: a key typed for one
  // evaluator never reaches another, however fast the provider changes. Replacing the key never
  // requires turning Auto mode off; a running Auto mode uses it from its next evaluation.
  // The outcome of a key typed and not yet saved, or of the last save still running: "saved"
  // when there was nothing to save. Activation and the test wait for it, so they read the key
  // on screen, and a failed save stops them instead of falling back on the previous key.
  private async flushKey(slot?: string): Promise<"saved" | "invalid" | "failed"> {
    window.clearTimeout(this.keySaveTimer);
    const pending = this.pendingKey;
    this.pendingKey = undefined;
    if (pending?.key) {
      const current = () => this.evaluator && keySlot(this.evaluator) === pending.slot;
      if (!API_KEY_FORMAT.test(pending.key)) {
        // Kept for its slot, and newer than any write still running: an activation after the
        // debounce must still see it.
        this.keyLatest.set(pending.slot, ++this.keySeq);
        this.keyIssues.set(pending.slot, "invalid");
        if (current()) this.evaluatorMessage("This API key is not valid.");
      } else
        void this.writeKey(pending.slot, pending.key, (ok) => {
          if (current())
            this.evaluatorMessage(
              ok ? "Key saved." : "The key could not be saved to encrypted storage.",
              ok ? "ok" : "",
            );
        });
    }
    await this.keyOps;
    // Judged for the destination asked about, never from another one's last write.
    return (slot && this.keyIssues.get(slot)) || "saved";
  }

  // Saves and removals run one after another, in the order they were made, so the last one is
  // what storage keeps; only the newest updates the running key and what Settings shows.
  private writeKey(slot: string, value: string, done: (ok: boolean) => void): Promise<boolean> {
    const seq = ++this.keySeq;
    this.keyLatest.set(slot, seq);
    const write = this.keyOps.then(async () => {
      let ok = true;
      try {
        await host.storage.set({ key: slot, value, secret: true });
      } catch {
        ok = false;
      }
      // Only the slot's latest attempt decides its state: an older write settling late never
      // clears an invalid key typed after it.
      if (this.keyLatest.get(slot) === seq) {
        if (ok) this.keyIssues.delete(slot);
        else this.keyIssues.set(slot, "failed");
      }
      if (seq !== this.keySeq) return ok;
      if (ok && this.autoEnabled && this.autoSlot === slot) this.autoKey = value;
      if (ok && this.evaluator && keySlot(this.evaluator) === slot) {
        this.keySaved = Boolean(value);
        this.settingsView.showKey(this.keySaved);
      }
      done(ok);
      return ok;
    });
    this.keyOps = write;
    return write;
  }

  // Only a Custom server goes without a key; removing it is a deliberate act, never an empty
  // field left behind by a paste.
  private async removeKey(): Promise<void> {
    const slot = this.evaluator && keySlot(this.evaluator);
    if (!slot) return;
    this.pendingKey = undefined;
    window.clearTimeout(this.keySaveTimer);
    await this.writeKey(slot, "", (ok) => {
      if (!ok) this.evaluatorMessage("The key could not be removed from encrypted storage.");
    });
  }

  private evaluatorMessage(text: string, tone = ""): void {
    const note = this.root.querySelector<HTMLElement>("#settings [data-ev-message]");
    if (!note) return;
    note.textContent = text;
    note.dataset.tone = tone;
  }

  private openEvaluator(focus: string, message?: string): void {
    this.settingsView.openEvaluator(focus);
    if (message) this.evaluatorMessage(message);
  }

  // Any change to the evaluator or its cutoffs turns Auto mode off before anything else, so no
  // decision made under the old choice can be used once the new one is on screen.
  private invalidateAuto(): void {
    if (this.autoEnabled) {
      this.resetAuto("Auto mode disabled");
      this.pokePoll();
    } else {
      this.autoGeneration++;
    }
  }

  private async changeEvaluator(el: HTMLInputElement | HTMLSelectElement): Promise<void> {
    const prev = this.evaluator;
    const name = el.dataset.evField;
    const cut = el.dataset.evCut as Axis | undefined;
    let next: EvaluatorSettings | undefined;
    if (name === "provider") next = settingsFor(el.value as Provider);
    else if (!prev) return;
    // A different evaluator never inherits the cutoffs measured, or set, for another one.
    else if (name === "model")
      next = { ...settingsFor(prev.provider, el.value.trim()), baseUrl: prev.baseUrl };
    else if (name === "baseUrl") {
      const baseUrl = canonicalBaseUrl(el.value) ?? el.value.trim();
      next =
        baseUrl === prev.baseUrl ? prev : { ...settingsFor(prev.provider, prev.model), baseUrl };
    } else if (name === "builtIn" && el instanceof HTMLInputElement)
      next = el.checked
        ? { ...prev, builtIn: true, cutoffs: { ...AUTO_THRESHOLDS } }
        : { ...prev, builtIn: false };
    else if (cut && AXES.includes(cut)) {
      const text = el.value.trim();
      const value = text === "" ? null : Number(text);
      next = {
        ...prev,
        cutoffs: {
          ...prev.cutoffs,
          [cut]:
            value !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null,
        },
      };
    }
    if (!next || next === prev) return;
    this.invalidateAuto();
    this.evaluator = next;
    // Redrawn once the focus has landed: a change fired by Tab precedes the move to the next
    // field, which a redraw in between would leave on the page's body.
    window.setTimeout(() => this.settingsView.refresh(), 0);
    this.renderRecipient();
    try {
      await host.storage.set({ key: EVALUATOR_STORAGE, value: next, secret: true });
    } catch {
      if (this.evaluator === next)
        this.evaluatorMessage("The evaluator could not be saved to encrypted storage.");
    }
    await this.refreshKeySaved(next);
  }

  private async refreshKeySaved(settings = this.evaluator): Promise<void> {
    const slot = settings && keySlot(settings);
    let saved = false;
    try {
      saved = Boolean(slot && (await host.storage.get<string>({ key: slot, secret: true })));
    } catch {
      saved = false;
    }
    // A read that settles after another change must not paint its answer on the new choice.
    if (settings !== this.evaluator || saved === this.keySaved) return;
    this.keySaved = saved;
    this.settingsView.showKey(saved);
  }

  private async testEvaluator(): Promise<void> {
    const settings = this.evaluator;
    const config = settings && evaluatorConfig(settings);
    if (!settings || !config) {
      this.settingsView.focus(
        fieldId(settings ? (firstMissing(settings) ?? "evModel") : "evProvider"),
      );
      return;
    }
    const slot = keySlot(settings);
    const flushed = await this.flushKey(slot);
    if (flushed !== "saved") {
      this.evaluatorMessage(
        flushed === "invalid"
          ? "This API key is not valid."
          : "The key could not be saved to encrypted storage.",
      );
      return;
    }
    const key =
      (slot && (await host.storage.get<string>({ key: slot, secret: true }).catch(() => ""))) || "";
    if (settings !== this.evaluator) return;
    if (keyRequired(settings) && !key) {
      this.settingsView.focus("autoKey");
      return;
    }
    this.evaluatorMessage("Checking the connection…", "busy");
    const verdict = await this.broker.checkEvaluator(config, key);
    if (settings !== this.evaluator) return;
    const [text, tone] =
      verdict === "valid"
        ? [`Connected. ${config.model} is available.`, "ok"]
        : verdict === "invalid"
          ? ["The evaluator refused this API key.", ""]
          : verdict === "model-missing"
            ? [`${config.model} is not available with these settings.`, ""]
            : verdict === "outdated"
              ? [VERSION_MISMATCH, ""]
              : ["The evaluator could not be reached. Try again.", ""];
    this.evaluatorMessage(text, tone);
  }

  private async copyAgentPrompt(button: HTMLElement): Promise<void> {
    const settings = this.evaluator;
    const prompt = settings && agentPrompt(settings);
    // No runnable command for an evaluator not yet complete: the page opens on what it lacks.
    if (!settings || !prompt) {
      this.settingsView.focus(
        fieldId(settings ? (firstMissing(settings) ?? "evModel") : "evProvider"),
      );
      return;
    }
    try {
      await host.clipboard.writeText({ text: prompt });
      this.evaluatorMessage("Prompt copied.", "ok");
    } catch {
      this.evaluatorMessage("The prompt could not be copied.");
    }
    button.focus();
  }

  private renderRecipient(): void {
    const text = recipient(this.evaluator);
    for (const el of this.root.querySelectorAll<HTMLElement>("[data-auto-recipient]"))
      el.textContent = text;
  }

  // `auto` false: a human approval stopped before the SQL ran. That is no Auto mode hold, so it
  // reads as its own notice and never becomes an Auto status or an Audit Trail hold.
  private reviewCard(card: Card, reason: string, auto = true): void {
    if (!this.cards.includes(card)) return;
    card.state = "ready";
    if (card.authorityLost) {
      this.drop(card.id);
      return;
    }
    if (auto) card.autoStatus = `Needs review: ${reason}`;
    else card.executionNotice = reason;
    this.renderQueue(card.id);
  }

  // A ready read this activation has not tried yet: Auto mode evaluates it once the evaluator
  // and the run budget free up, however long that takes.
  private autoWillTake(card: Card): boolean {
    return (
      card.state === "ready" &&
      card.autoAttempt !== this.autoGeneration &&
      !card.authorityLost &&
      !this.autoDeferred.has(card.id) &&
      classifyQuery(card.sql, this.databaseType).class === "read"
    );
  }

  // Ready, still within the deadlines approve() enforces, its load check done when it may still
  // auto-deny it, and Auto mode neither evaluating it nor going to: only a human can decide it.
  // A timed-out evaluation hands its card back at once, before its awaited calls ever settle.
  private waitsForHuman(card: Card): boolean {
    const evaluating = card === this.autoCard && !this.autoAbort?.signal.aborted;
    const now = Date.now();
    return (
      card.state === "ready" &&
      !card.authorityLost &&
      card.expiresAt > now &&
      card.leaseExpiresAt > now &&
      !(this.autoDenying() && !card.loadChecked) &&
      !(this.autoEnabled && (evaluating || this.autoWillTake(card)))
    );
  }

  // Auto-deny heavy queries, read from the current connection's preferences only: right after a
  // switch get() can still hold the previous connection's.
  private autoDenying(): boolean {
    return (
      this.settingsStore.get().autoDenyHeavy &&
      this.settingsStore.loadedForConnection(this.connectionName)
    );
  }

  private async evaluateNext(): Promise<void> {
    if (!this.autoEnabled || this.autoBusy || this.autoRuns >= AUTO_RUNS_MAX) return;
    if (this.autoHeld()) return;
    // Captured once: this attempt is judged against the choice Auto mode was switched on with.
    const rule = this.autoRule;
    if (!rule) return;
    const card = this.cards.find((c) => this.autoWillTake(c));
    if (!card) return;
    const generation = this.autoGeneration;
    const hold = this.holdGeneration;
    const conn = this.connGeneration;
    const active = this.activeGen;
    const lease = card.leaseId;
    const sql = card.sql;
    card.autoAttempt = generation;
    const valid = () =>
      this.autoEnabled &&
      generation === this.autoGeneration &&
      hold === this.holdGeneration &&
      conn === this.connGeneration &&
      active === this.activeGen &&
      this.cards.includes(card) &&
      card.state === "ready" &&
      !card.authorityLost &&
      card.leaseId === lease &&
      card.sql === sql &&
      card.expiresAt > Date.now() &&
      card.leaseExpiresAt > Date.now();
    this.autoBusy = true;
    this.autoCard = card;
    const controller = new AbortController();
    this.autoAbort = controller;
    // The evaluator is freed at the deadline or when the calls settle, whichever comes first: a
    // host call that never answers must not hold back, unalerted, every read queued behind it.
    let freed = false;
    const free = (): void => {
      if (freed) return;
      freed = true;
      if (this.autoAbort !== controller) return;
      this.autoBusy = false;
      this.autoCard = undefined;
    };
    const timer = window.setTimeout(() => {
      controller.abort();
      if (valid()) {
        // Once the read left, this deadline is the evaluator not answering in time, whatever
        // the broker saw of the cancellation.
        if (card.autoSent) card.autoFailure = { stage: "timeout" };
        this.reviewCard(card, "Evaluation timed out. Approve manually");
      }
      free();
      void this.evaluateNext();
    }, 15000);
    let run: Promise<void> | undefined;
    try {
      card.autoStatus = AUTO_EVALUATING;
      card.autoModel = rule.config.model;
      card.autoFailure = undefined;
      this.renderQueue(card.id);
      if (!(await this.checkConnection()) || !valid() || controller.signal.aborted) return;
      // Waited for before anything leaves for the provider, so auto-deny, which reserves a heavy
      // card in the tick its check settles, decides first. A Heavy query alert alone holds
      // nothing: the read goes on to the evaluation and runs if the evaluator clears it.
      const load = card.load;
      await load;
      if (!valid() || controller.signal.aborted || card.load !== load) return;
      const analysis = await this.annotator.inspectRead(
        sql,
        () => valid() && !controller.signal.aborted,
      );
      if (!valid() || controller.signal.aborted) return;
      if (!analysis?.complete || !analysis.input) {
        this.reviewCard(card, analysis?.reasons[0] ?? "Metadata unavailable");
        return;
      }
      if (!(await this.checkConnection()) || !valid() || controller.signal.aborted) return;
      card.autoSent = true;
      const evaluation = await this.broker.evaluate(
        card.id,
        lease,
        this.connScopeKey()!,
        this.autoKey,
        analysis.input,
        controller.signal,
        rule,
      );
      if (!valid() || controller.signal.aborted) return;
      if (!validEvaluation(evaluation, rule)) {
        card.autoFailure = { stage: "response" };
        this.reviewCard(card, "Invalid evaluator response or stale policy/model");
        return;
      }
      card.evaluation = evaluation;
      if (!currentEvaluation(evaluation, rule)) {
        this.reviewCard(card, refusalReason(evaluation));
        return;
      }
      card.autoStatus = AUTO_APPROVED;
      // approve() reserves the card before its first await, so the finally below frees the
      // evaluator for the next read while this one executes.
      this.autoRuns++;
      run = this.approve(card.id, false, evaluation);
    } catch (err) {
      // Whoever aborted this attempt (the deadline, a disable) already said why; a late error
      // must not rewrite it.
      if (valid() && !controller.signal.aborted) {
        // Read from the error's data, not its class: a host outside the page sends data only.
        const failure = evaluationFailure({ diagnostic: (err as { failure?: unknown })?.failure });
        if (failure) card.autoFailure = failure;
        this.reviewCard(card, "Evaluator or metadata unavailable. Approve manually");
      }
    } finally {
      window.clearTimeout(timer);
      free();
      // Cut off by a person's write, the card is no longer this attempt's: a retry may own it.
      if (
        card.state === "ready" &&
        card.autoStatus === AUTO_EVALUATING &&
        hold === this.holdGeneration
      )
        this.reviewCard(card, "Evaluation cancelled or authority changed");
      void this.evaluateNext();
    }
    if (!run) return;
    try {
      await run;
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
    } finally {
      this.autoRuns--;
      void this.evaluateNext();
    }
  }

  private async resetSettings(): Promise<void> {
    await this.settingsStore.reset();
    // Re-render the open overlay to the defaults, re-sync the header switches and hint, and clear
    // the schema (schemaAccess is back off).
    this.settingsView.open();
    this.onSettingsChanged();
    void this.reportSchema();
  }

  // Selecting a mode: a drop (or read) applies at once; a raise opens the confirm modal,
  // which applies it only once the human confirms (destructive also types the db name).
  private requestMode(next: RiskMode): void {
    if (next === this.mode) {
      return;
    }
    if (modeRank(next) <= modeRank(this.mode)) {
      this.applyMode(next);
      return;
    }
    this.openModeArm(next);
  }

  private openModeArm(next: RiskMode): void {
    // Raising the mode leaves Auto mode on, still limited to reads; the confirm says so.
    const waits = next === "write" ? "Writes" : "Destructive statements";
    const autoNotice = this.autoEnabled
      ? `${waits} always wait for you. Auto mode only approves reads.`
      : undefined;
    if (next === "write") {
      this.confirmModal.open({
        tone: "write",
        heading: "Enable Write Mode",
        body: "Write mode lets you approve INSERT and UPDATE statements. Each still runs only on your one-click approval, one at a time.",
        autoNotice,
        confirmLabel: "Enable Write Mode",
        onConfirm: () => this.applyMode("write"),
      });
      return;
    }
    // Destructive types the database name to confirm; a blank target (no connection
    // captured) can never match, so the confirm stays locked, fail-closed.
    this.confirmModal.open({
      tone: "destructive",
      heading: "Enable Destructive Mode",
      body: "Destructive mode lets you approve DELETE, DROP, TRUNCATE and other data-changing statements. Type the database name to confirm.",
      autoNotice,
      confirmLabel: "Enable Destructive Mode",
      challenge: {
        label: "Type the database name to confirm",
        expected: this.conn?.databaseName ?? "",
        placeholder: this.conn?.databaseName || "database name",
      },
      onConfirm: () => this.applyMode("destructive"),
    });
  }

  // Commit a mode change: re-render the badge, mode surfaces and armed banner, re-gate
  // the queue, and re-post the snapshot so the agent sees the new mode.
  private applyMode(next: RiskMode): void {
    if (next === this.mode) {
      return;
    }
    // Auto mode stays as it is: the armed mode never widens what it may approve (`ceiling`).
    this.mode = next;
    this.renderConnLabel();
    this.renderModeSurfaces();
    this.renderQueue();
    void this.reportConnection();
  }

  // Re-render both mode controls (the bar's access selector, the settings overlay when open)
  // and the armed chips in place, without a full shell rebuild.
  private renderModeSurfaces(): void {
    // A confirmed arm hands the focus back to the control it came from, rebuilt here.
    const focused = (document.activeElement as HTMLElement | null)?.closest?.(
      "#accessCtl, #modeCtlSettings",
    )?.id;
    const bar = this.root.querySelector<HTMLElement>("#accessCtl");
    if (bar) {
      bar.innerHTML = accessSelector(this.mode, this.confirmRow());
    }
    const overlay = this.root.querySelector<HTMLElement>("#modeCtlSettings");
    if (overlay) {
      overlay.innerHTML = modeDropdown(this.mode);
    }
    if (focused) {
      this.root
        .querySelector<HTMLElement>(`#${focused} [data-mode-trigger]`)
        ?.focus({ preventScroll: true });
    }
    this.renderArmed();
    this.renderAccessCue();
  }

  // Double confirmation, in the bar's access menu while a mode is armed; the full settings
  // screen always shows it, to preconfigure.
  private confirmRow(): string {
    const name = "Double confirmation";
    const on = this.settingsStore.get().confirmWrites;
    return `<label class="qs-row switch-row"><span class="qs-name">${name}</span>${switchInput("confirmWrites", name, on)}</label>`;
  }

  // The header's armed chips: AUTO MODE, then the armed mode to its right, each with an X that
  // turns off only its own.
  private renderArmed(): void {
    const el = this.root.querySelector<HTMLElement>("#armed");
    if (!el) {
      return;
    }
    const auto = this.autoEnabled
      ? `<span class="armed-chip auto"><span class="armed-ico">${autoIcon}</span>AUTO MODE<button class="armed-off" type="button" data-auto-toggle title="Disable Auto mode" aria-label="Disable Auto mode">${xIcon}</button></span>`
      : "";
    if (this.mode === "read") {
      el.innerHTML = auto;
      return;
    }
    const tone = this.mode === "destructive" ? "destructive" : "write";
    const label = this.mode === "destructive" ? "DESTRUCTIVE MODE" : "WRITE MODE";
    const icon = this.mode === "destructive" ? alertTriangleIcon : pencilIcon;
    el.innerHTML = `${auto}<span class="armed-chip ${tone}"><span class="armed-ico">${icon}</span>${label}<button class="armed-off" type="button" data-disarm title="Disarm, back to read-only" aria-label="Disarm, back to read-only">${xIcon}</button></span>`;
  }

  // A setting changed (from either surface): re-sync both control surfaces, re-read Recently
  // resolved at its count, and re-annotate the pending cards so a dropped detection axis stops
  // flagging at once.
  private onSettingsChanged(): void {
    this.syncSettingControls();
    const hint = this.root.querySelector<HTMLElement>("#schemaHint");
    if (hint) {
      const on = this.settingsStore.get().schemaAccess;
      hint.dataset.on = String(on);
      hint.querySelector(".sa-hint")?.setAttribute("aria-label", schemaAccessLabel(on));
    }
    // Double confirmation changes which approvals run straight from the card.
    this.renderQueue();
    void this.refreshRecent();
    for (const card of [...this.cards]) {
      void this.analyzeSchema(card);
    }
  }

  // Mirror the live settings into every rendered control (access menu and overlay)
  // by property, not a rebuild, so the input the human just touched keeps its focus.
  private syncSettingControls(): void {
    const s = this.settingsStore.get();
    for (const el of this.root.querySelectorAll<HTMLElement>("[data-setting]")) {
      const key = el.dataset.setting as keyof Settings;
      const value = s[key];
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        el.checked = Boolean(value);
      } else if (el instanceof HTMLSelectElement) {
        el.value = String(value);
      }
    }
  }

  private async poll(): Promise<void> {
    if (!this.polling) {
      return;
    }
    if (this.pollBusy) {
      this.pollAgain = true;
      return;
    }
    this.pollBusy = true;
    let claimed = false;
    const connection = this.connGeneration;
    const active = this.activeGen;
    const attention = this.cards
      .filter((c) => !c.handedOff && this.waitsForHuman(c))
      .slice(0, ATTENTION_MAX);
    const leases = attention.map((c) => c.leaseId);
    try {
      const res = await this.broker.pending(
        this.connScopeKey(),
        attention.map((c) => c.id),
      );
      if (connection !== this.connGeneration || active !== this.activeGen) return;
      if (res.status === 401) {
        this.polling = false;
        this.paired = false;
        this.serverHeader = undefined;
        this.serverIdentity = null;
        this.resetAuto("Pairing lost");
        this.activeGen++;
        this.mode = "read";
        await this.broker.clearToken();
        this.renderPairing("This tab was unpaired. Enter a fresh code to reconnect.");
        return;
      }
      // The broker stamps every authenticated answer, its errors included, so each one is
      // current; one without the header is not from a Gatekeeper that reports its version.
      this.setServerHeader(res.serverIdentity);
      // Before the status: a standby answer carries no proposal and hands nothing to a human.
      if (res.standby) {
        this.enterHostStandby();
        this.pollFailures = 0;
        return;
      }
      if (res.generation !== undefined && res.generation !== this.attachedGeneration) {
        this.attach(res.generation);
      }
      // Only a 2xx is an answer: an error status still counts as connected below, but the
      // popover's "Last answer" age keeps growing.
      if (res.status >= 200 && res.status < 300) {
        this.brokerAnsweredAt = Date.now();
        // Only a card still waiting under the lease it was reported with: one that ran or moved
        // on meanwhile is reported again if it comes back to a human.
        attention.forEach((card, i) => {
          if (card.leaseId === leases[i] && this.waitsForHuman(card)) card.handedOff = true;
        });
      }
      if (res.status === 200) {
        this.invitation?.dismiss();
        claimed = true;
        if (!res.proposal) {
          const unreadable = new Error(res.unreadable?.message);
          unreadable.name = res.unreadable?.name ?? unreadable.name;
          throw unreadable;
        }
        this.claim(res.proposal);
      } else if (res.status === 204 && this.invitation) {
        const lease = this.attachedGeneration;
        void this.invitation.offer(
          () =>
            this.polling &&
            this.paired &&
            this.restoredQueue &&
            !this.hostStandby &&
            lease !== undefined &&
            lease === this.attachedGeneration &&
            active === this.activeGen &&
            connection === this.connGeneration &&
            this.tab === "queue" &&
            !this.selection.queue &&
            !this.cards.length &&
            !document.hidden &&
            !this.root.querySelector(".detail:not([hidden])"),
        );
      }
      this.pollFailures = 0;
      this.setConnectionState("connected");
    } catch (err) {
      // Stay quiet through a brief blip (e.g. the broker failing over during an
      // MCP reconnect); only surface the error once it has actually persisted.
      this.pollFailures++;
      if (this.pollFailures >= 3) {
        this.setConnectionState("error");
        if (active === this.activeGen) this.setServerHeader(null);
      } else if (this.connectionState !== "connecting") {
        this.setConnectionState("reconnecting");
      }
      host.log.error(err instanceof Error ? err : String(err));
    } finally {
      this.pollBusy = false;
      const again = this.pollAgain;
      this.pollAgain = false;
      // A call a takeover made stale still hands over to the poll the new owner asked for.
      if (this.polling && (active === this.activeGen || again)) {
        this.pollTimer = window.setTimeout(() => void this.poll(), claimed || again ? 0 : POLL_MS);
      }
    }
  }

  // The first answer under a lease generation starts the queue as a fresh start does. Another
  // generation than the one held before means another host held the lease meanwhile: what was
  // armed then is gone before any proposal of this one is shown.
  private attach(generation: number): void {
    this.invitation?.dismiss();
    this.restoredQueue = false;
    if (this.attachedGeneration !== undefined) this.releaseAuthority();
    this.attachedGeneration = generation;
    if (this.hostStandby) {
      this.hostStandby = false;
      this.renderShell();
      void this.refreshRecent();
    }
    void this.loadInflight();
    void this.reportConnection();
    void this.reportSchema();
  }

  // Not a tab demotion: this tab keeps polling and takes the lease back once it is free.
  private enterHostStandby(): void {
    this.attachedGeneration = undefined;
    if (this.hostStandby) return;
    this.hostStandby = true;
    this.releaseAuthority();
    this.renderHostStandby();
  }

  // Disarms the mode and Auto mode, and drops every card whose SQL was not dispatched: their
  // leases are gone. A running card stays with approve(), which records how it ended.
  private releaseAuthority(): void {
    for (const card of [...this.cards]) {
      if (card.state !== "executing" && card.state !== "posting") this.drop(card.id);
    }
    // A Write or Destructive confirmation still open would arm the new tenure on its click.
    this.confirmModal.cancel();
    this.resetAuto("Tab ownership changed");
    this.mode = "read";
    this.renderModeSurfaces();
  }

  private renderHostStandby(): void {
    this.releaseShell();
    this.root.innerHTML = `
      <div class="standby">
        <div class="standby-card">
          <span class="standby-ico">${copyIcon}</span>
          <h1>Open somewhere else</h1>
          <p>Only one Gatekeeper can approve at a time. This one takes over when the other closes.</p>
        </div>
      </div>`;
  }

  // Re-poll (and refresh the roster) right now instead of waiting out the
  // interval, so pending proposals appear the instant the tab regains focus or
  // is reopened, without spawning a second poll loop (a call in flight runs it after).
  private pokePoll(): void {
    if (!this.polling) {
      return;
    }
    if (this.pollTimer !== undefined) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    void this.poll();
    void this.pollRoster(++this.pollGeneration);
    if (this.tab === "queue") void this.refreshRecent();
  }

  private async pollRoster(generation: number): Promise<void> {
    // A stale generation means a re-pair superseded this loop; bail so re-pairing
    // cannot leave two roster loops running at once.
    if (!this.polling || generation !== this.pollGeneration) {
      return;
    }
    try {
      const sessions = await this.broker.sessions(this.connScopeKey());
      if (sessions !== null) {
        this.roster = sessions;
        this.renderRoster();
      }
    } catch {
      // The roster is low-stakes context; a stale one is fine, and its failures
      // must not fight poll() over the connection-status indicator.
    }
    window.setTimeout(() => void this.pollRoster(generation), ROSTER_POLL_MS);
  }

  private renderRoster(): void {
    const el = this.root.querySelector<HTMLElement>("#roster");
    if (!el) {
      return;
    }
    const now = Date.now();
    const rows = this.roster
      .map((s) => ({ s, p: presence(s, now) }))
      // Keep a gone agent listed only while it still owns an open request the
      // human might act on; otherwise drop it so the roster stays current.
      .filter((r) => r.p !== "gone" || r.s.pendingCount > 0)
      .sort((a, b) => PRESENCE_ORDER[a.p] - PRESENCE_ORDER[b.p] || b.s.lastActive - a.s.lastActive);
    // Skip the rebuild (and the pulse restart) when only the relative ages moved;
    // tick() keeps those fresh in place.
    const sig = JSON.stringify(
      rows.map((r) => [r.s.sessionId, r.p, r.s.sessionLabel, r.s.lastIntent]),
    );
    if (sig === this.rosterSig) {
      return;
    }
    this.rosterSig = sig;
    const live = rows.filter((r) => r.p !== "gone").length;
    // The empty right pane says whether an agent is there, so it follows the roster.
    const active = rows.some((r) => r.p === "active");
    if (live !== this.liveAgents || active !== this.agentsActive) {
      this.liveAgents = live;
      this.agentsActive = active;
      if (!this.selection[this.tab]) this.renderSelection();
    }
    const open = this.root.querySelector<HTMLElement>("#agentsPop")?.hidden === false;
    const focused = el.contains(document.activeElement);
    el.innerHTML = agentsStripHtml(rows, live);
    this.layoutStrip();
    // A font swap can widen the chips without resizing the strip itself.
    if (document.fonts?.status === "loading") {
      void document.fonts.ready.then(() => this.layoutStrip());
    }
    if (open) this.setAgentsPopOpen(true);
    if (focused) this.refocusStrip();
    for (const loop of this.rosterLoops) {
      loop.stop();
    }
    this.rosterLoops = [...el.querySelectorAll('[data-presence="active"] .presence-dot')].map(
      (dot) => pulse(dot),
    );
  }

  private claim(proposal: Proposal): void {
    const existing = this.cards.find((c) => c.id === proposal.id);
    if (existing) {
      // Keep the fresher lease if /inflight and a re-offered /pending race on the
      // same proposal, so a live lease is never overwritten by a stale one.
      if (proposal.leaseExpiresAt >= existing.leaseExpiresAt) {
        if (proposal.leaseId !== existing.leaseId) {
          existing.autoAttempt = undefined;
          existing.authorityLost = false;
          existing.evaluation = undefined;
          existing.handedOff = undefined;
        }
        existing.leaseId = proposal.leaseId;
        existing.leaseExpiresAt = proposal.leaseExpiresAt;
      }
      // A check started under an earlier session was or will be cut short at its next host call.
      if (existing.loadSession !== this.activeGen && existing.state === "ready")
        this.startLoad(existing, false);
      void this.evaluateNext();
      return;
    }
    // Skip a proposal already past its TTL (re-adopted from /inflight right after a
    // reload, before the broker swept it) so it never flashes at 0:00 then vanishes.
    if (proposal.expiresAt - Date.now() <= 0) {
      return;
    }
    const card: Card = { ...proposal, state: "ready", endSeen: false, sqlPinned: false };
    this.cards.push(card);
    this.startLoad(card, true);
    this.renderQueue(card.id);
    void this.analyzeSchema(card);
    void this.evaluateNext();
  }

  // Annotate the card with the tables and PII-suspect columns the query touches. Only the
  // presence flags derived from it ride the decision to the broker, never a table or column
  // name, so the agent gains no schema knowledge.
  private async analyzeSchema(card: Card): Promise<void> {
    const settings = this.settingsStore.get();
    const schema = await this.annotator.schemaFor(card.sql);
    // A mid-fetch connection switch yields undefined; leave the prior annotation
    // rather than blanking a card whose columns simply could not be resolved.
    if (schema === undefined) {
      return;
    }
    card.schema = filterSchema(schema, settings);
    // Raw, before the display toggles: the audit trail is a durable security record, so it
    // keeps every flag even on a connection whose detection toggles are off.
    if (schema) {
      card.sensitivity = recordedSensitivity(schema);
    }
    this.renderCardSchema(card);
  }

  // One promise per card, shared by the card, Auto mode and auto-deny. Only a card's
  // arrival may auto-deny it: a recheck after a schema change never rejects a waiting card.
  private startLoad(card: Card, arrival: boolean): void {
    const plan = planLoad(card.sql, this.databaseType);
    card.loadSession = this.activeGen;
    card.loadResult = checkLoad(plan, "pending");
    // A restart drops the previous result's estimates at once.
    this.renderCardLoad(card);
    const bound = {
      generation: this.connGeneration,
      active: this.activeGen,
      lease: card.leaseId,
      sql: card.sql,
    };
    let settle!: (result: LoadResult) => void;
    const load = new Promise<LoadResult>((resolve) => {
      settle = resolve;
    });
    card.load = load;
    let expired = false;
    const timer = window.setTimeout(() => {
      expired = true;
      settle(checkLoad(plan, "timeout"));
    }, LOAD_DEADLINE_MS);
    const live = () =>
      !expired &&
      card.load === load &&
      card.state === "ready" &&
      this.cards.includes(card) &&
      this.activeGen === bound.active;
    this.annotator
      .inspectLoad(card.sql, live)
      .then(
        (result) => settle(result ?? checkLoad(plan, "unavailable")),
        () => settle(checkLoad(plan, "unavailable")),
      )
      .finally(() => window.clearTimeout(timer));
    void load.then((result) => {
      if (
        card.load !== load ||
        !this.cards.includes(card) ||
        bound.generation !== this.connGeneration
      )
        return;
      card.loadResult = result;
      // Set in the same tick as auto-deny reserves a heavy card, so no poll sees it in between.
      card.loadChecked = true;
      this.renderCardLoad(card);
      if (arrival) void this.autoDeny(card, load, bound);
      // A write held back while auto-deny could still take it now waits for a human, unless
      // auto-deny just reserved it (synchronously, above): counting it would replay the badge.
      this.renderAccessCue();
    });
  }

  // The badge, the matrix (a table's estimate opens on its name) and the reason move together,
  // whichever of the load check and the column analysis lands last.
  private renderCardLoad(card: Card): void {
    const id = CSS.escape(card.id);
    const load = { id: card.id, result: card.loadResult };
    const badge = this.root.querySelector<HTMLElement>(`#hb-${id}`);
    if (badge) badge.innerHTML = heavyBadge(card.loadResult?.heavy);
    const host = this.root.querySelector<HTMLElement>(`#cm-${id}`);
    const cause = this.root.querySelector<HTMLElement>(`#cl-${id}`);
    const regions = [host, cause].filter((n): n is HTMLElement => n !== null);
    const active = regions[0]?.ownerDocument?.activeElement ?? null;
    const inside = Boolean(active && regions.some((r) => r.contains(active)));
    const ref = inside ? active?.getAttribute("data-ref") : null;
    let matrix = "";
    if (host) {
      const cls = classifyQuery(card.sql, this.databaseType).class;
      matrix = accessMatrix(card.sql, this.databaseType, cls, card.schema, load);
      host.innerHTML = matrix;
    }
    if (cause) cause.innerHTML = loadInner(load, matrix !== "");
    if (!inside) return;
    // A reader on a table's estimate stays on that table, in the matrix or in the reason; when
    // the estimate is gone (a recheck), the focus goes to the open row, as for any rebuild.
    const next = ref
      ? regions
          .map((r) => r.querySelector<HTMLElement>(`[data-ref="${CSS.escape(ref)}"]`))
          .find(Boolean)
      : null;
    if (next) next.focus();
    else this.focusSelectedRow();
  }

  // Bound to the session, lease and SQL the load check started under, both before the
  // reservation and after the post, so a re-pair or re-offer is never decided on stale facts.
  private async autoDeny(
    card: Card,
    load: Promise<LoadResult>,
    bound: { generation: number; active: number; lease: string; sql: string },
  ): Promise<void> {
    const same = () =>
      this.cards.includes(card) &&
      card.load === load &&
      card.leaseId === bound.lease &&
      card.sql === bound.sql &&
      this.activeGen === bound.active &&
      this.connGeneration === bound.generation;
    if (
      !card.loadResult?.heavy ||
      card.state !== "ready" ||
      card.authorityLost ||
      !same() ||
      !this.autoDenying()
    )
      return;
    if (this.autoCard === card) this.autoAbort?.abort();
    // The audit row and history record why Auto mode stopped, never the evaluation it cut short.
    if (card.autoStatus === AUTO_EVALUATING) card.autoStatus = `Needs review: ${HEAVY_REASON}`;
    // Reserved before the await, like a click on Reject, so nothing else can take the card.
    this.setCardState(card.id, "rejecting");
    const sent = agentMessage(AUTO_DENY_MESSAGE, planLoad(card.sql, this.databaseType).hints);
    const posted = await this.postResult(card, {
      status: "rejected",
      reason: sent,
      declinedBy: "load",
    });
    // An undelivered rejection only releases the reservation, so the card returns to manual
    // review undecided. A delivered one is final for the broker, whatever changed meanwhile.
    if (!posted) {
      // The reservation above changed the state; TypeScript still narrows it to "ready".
      if (this.cards.includes(card) && (card.state as CardState) === "rejecting")
        this.setCardState(card.id, "ready");
      return;
    }
    this.finish(card.id, "rejected", AUTO_DENY_NOTE, {
      declinedBy: "load",
      recorded: true,
      sent,
      autoDenied: true,
    });
  }

  private async renew(): Promise<void> {
    for (const card of [...this.cards]) {
      // Renew while a human deliberates (ready) and while the approved query
      // runs (executing). An unrenewed executing card would expire mid-query
      // and be failed as execution_unknown even though it actually succeeded.
      if (card.state !== "ready" && card.state !== "executing" && card.state !== "approving") {
        continue;
      }
      const leaseId = card.leaseId;
      try {
        const res = await this.broker.renew(card.id, leaseId);
        // Re-claimed under a fresh lease while this call was in flight, it lives on; dropped, the
        // request id may already be on a fresh card, which this answer is not about.
        if (!this.holds(card, leaseId)) continue;
        if (res.ok) {
          card.leaseExpiresAt = res.leaseExpiresAt;
          continue;
        }
        this.resolveLostLease(card, res.state);
      } catch {
        // Transient broker error; keep the card and retry next cycle.
      }
    }
  }

  // An executing card is never dropped here: approve() owns it and writes a history row
  // down every one of its paths, and finish() is a no-op once the card is gone, so
  // dropping it lost the record of a query that really ran.
  private resolveLostLease(card: Card, state?: RequestState): void {
    card.authorityLost = true;
    if (card.state !== "ready") {
      return;
    }
    // Both states are the server's answer to the renewal, so the ending is already recorded.
    if (state === "expired") {
      this.finish(card.id, "expired", "expired", { recorded: true });
      return;
    }
    // No word of its own: the row would read as a timeout, so the note carries the truth.
    if (state === "cancelled") {
      this.finish(card.id, "expired", CANCELLED_NOTE, { recorded: true });
      return;
    }
    // Back in the pool (or the broker said nothing): the next poll re-offers it.
    this.drop(card.id);
  }

  private tick(): void {
    this.maybeCheckConnection();
    this.maybeCheckEndpoint();
    this.renderCheckTimes();
    this.renderAgentLinkTimes();
    // An open legend entry follows a resize the way the server popover does.
    const legendEntry = this.root.querySelector(".lg-slot:is(:hover, :focus-within)");
    if (legendEntry) placeLegendPop(legendEntry);
    const now = Date.now();
    for (const card of [...this.cards]) {
      if (card.state === "ready" && card.expiresAt - now <= 0) {
        this.finish(card.id, "expired", "expired");
        continue;
      }
      if (card.state !== "ready") continue;
      const remaining = card.expiresAt - now;
      const leaseEl = this.root.querySelector<HTMLSpanElement>(`[data-card="${card.id}"] .lease`);
      if (leaseEl) {
        leaseEl.className = remaining <= 45_000 ? "lease low" : "lease";
        leaseEl.textContent = clock(remaining);
      }
      const rowEl = this.root.querySelector<HTMLSpanElement>(
        `[data-row="${card.id}"] [data-lease]`,
      );
      if (rowEl) {
        rowEl.classList.toggle("low", remaining <= 45_000);
        rowEl.textContent = clock(remaining);
      }
    }
    this.tickRuns(now);
    if (this.tab === "queue" && !document.hidden && now - this.recentAt >= RECENT_REFRESH_MS) {
      void this.refreshRecent();
    }
    // Keep the resolved-history and roster ages current without re-rendering.
    this.root.querySelectorAll<HTMLSpanElement>("#listQueue .hage, #roster .rage").forEach((el) => {
      const t = Number(el.dataset.age);
      if (!Number.isNaN(t)) {
        el.textContent = relAge(t);
      }
    });
  }

  // Definitely-unwritable: a read-only Beekeeper connection or a replica endpoint. A
  // write/destructive card is blocked-by-connection when a mode is armed but this holds.
  private connectionReadOnly(): boolean {
    return (this.conn?.readOnly ?? false) || this.endpointRO?.replica === true;
  }

  // The queue list and, when a card is open on the right, that card. Counts: the tab says
  // how many wait for the human (as the Beekeeper tab title does), the group how many it lists.
  // `changed`: the one card this update is about. The open card is rebuilt only for its own
  // changes, so a proposal arriving elsewhere never resets a selection, a tooltip or a scroll.
  private renderQueue(changed?: string): void {
    const ready = this.cards.filter((c) => c.state === "ready").length;
    const count = this.root.querySelector<HTMLSpanElement>("#queueCount");
    if (count) {
      count.textContent = ready > 0 ? String(ready) : "";
    }
    this.detailView.setPendingCount(ready);
    this.renderQueueList();
    // The empty pane counts what waits, so it follows the queue too.
    const sel = this.selection[this.tab];
    if (!sel || (sel.kind === "card" && (changed === undefined || changed === sel.id))) {
      this.renderSelection();
    }
    this.updateTabTitle();
    this.renderAccessCue();
  }

  // The requests a higher mode would let a human approve, by class. None on a connection known
  // to be unwritable: no mode would let them run there.
  private accessNeeds(): ModeNeeds {
    if (this.connectionReadOnly()) return { write: 0, destructive: 0 };
    const waiting = this.cards.filter((c) => this.waitsForHuman(c));
    return modeNeeds(
      waiting.map((c) => classifyQuery(c.sql, this.databaseType)),
      this.mode,
    );
  }

  // The access button's badge plays its entrance for news only: a new level, or one more
  // request than last shown. A rebuild or a request leaving keeps it still. By count, not by id:
  // a request that lapsed without a render, then an arrival, keeps the total and plays nothing.
  private renderAccessCue(): void {
    const wrap = this.root.querySelector<HTMLElement>("#accessCtl .mode-dd.access");
    if (!wrap) return;
    const needs = this.accessNeeds();
    const level = cueLevel(needs);
    const total = needs.write + needs.destructive;
    const news = level !== null && (level !== this.shownLevel || total > this.shownTotal);
    this.shownLevel = level;
    this.shownTotal = total;
    patchAccessCue(wrap, needs, !news);
  }

  private renderQueueList(): void {
    const list = this.root.querySelector<HTMLElement>("#listQueue");
    if (!list) {
      return;
    }
    const selected = this.selection.queue?.id ?? null;
    const now = Date.now();
    // What waits for a decision; running rows say their own state.
    const ready = this.cards.filter((c) => c.state === "ready").length;
    const pending = this.cards.length
      ? this.cards
          .map((c) =>
            queueRowHtml(c, classifyQuery(c.sql, this.databaseType).class, c.id === selected, now),
          )
          .join("")
      : emptyListHtml("pending", this.connectionName);
    const recent = this.recentItems();
    const focused = list.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.row
      : undefined;
    // Nothing pending and nothing decided: one composition, the heads come with the first row.
    list.innerHTML =
      !this.cards.length && !recent.length
        ? emptyListHtml("queue", this.connectionName)
        : `${groupHeadHtml("Pending approval", ready, ready > 0)}${pending}${
            recent.length
              ? `${groupHeadHtml("Recently resolved", 0)}${recent
                  .map((h) => recentRowHtml(h, h.id === selected, this.databaseType))
                  .join("")}`
              : ""
          }`;
    for (const row of list.querySelectorAll<HTMLElement>('[data-select="card"]')) {
      if (row.dataset.row && !this.prevCardIds.has(row.dataset.row)) enter(row);
    }
    // A keyboard user keeps the row they were on (a decided card is now its outcome row), or
    // lands on the open tab once that row is gone.
    if (focused !== undefined) {
      const row = list.querySelector<HTMLElement>(`[data-row="${focused}"]`);
      if (row) row.focus({ preventScroll: true });
      else this.focusOpenTab();
    }
    this.prevCardIds = new Set(this.cards.map((c) => c.id));
  }

  // Surface the count of queries awaiting a decision in the Beekeeper tab so it
  // reads from the tab strip; only touch the host when the count changes.
  private updateTabTitle(): void {
    const pending = this.cards.filter((c) => c.state === "ready").length;
    const title = pending > 0 ? `Gatekeeper · ${pending}` : "Gatekeeper";
    if (title === this.lastTitle) {
      return;
    }
    this.lastTitle = title;
    void host.setTitle({ title });
  }

  private renderCardSchema(card: Card): void {
    // The matrix (a read's tables come from this analysis), the legend and the SQL marks move
    // together, so none of them describes a different analysis than the others.
    const id = CSS.escape(card.id);
    this.renderCardLoad(card);
    const legend = this.root.querySelector<HTMLElement>(`#cs-${id}`);
    if (legend) {
      paintLegend(legend, card.schema, card.id);
    }
    // Re-highlight the SQL now that the sensitive columns are known, so they light
    // up in the query text too, not only in the flags below.
    const body = this.root.querySelector<HTMLElement>(`#sqlbody-${CSS.escape(card.id)}`);
    if (body) {
      const unknown = classifyQuery(card.sql, this.databaseType).class === "unknown";
      body.innerHTML = sqlBody(card.sql, unknown, this.databaseType, card.schema);
    }
  }

  private setCardState(id: string, state: CardState): void {
    const card = this.cards.find((c) => c.id === id);
    if (card) {
      card.state = state;
      this.renderQueue(id);
    }
  }

  // Approving a statement no parser read: its SQL again and Run, whatever the mode or the
  // run-confirm setting. Confirming runs this request once and arms nothing.
  private confirmOnce(card: Card): void {
    const { id, sql, leaseId } = card;
    const active = this.activeGen;
    this.confirmModal.open({
      tone: "unknown",
      heading: "Run this statement?",
      body: "",
      facts: {
        // No mode bounds it, so the person is told it may write before Run (operator decision).
        sentence: `${UNREAD_SENTENCE} It can change data. ${runSentence(null, connTag(this.connectionName), true)}`,
        matrix: "",
      },
      sql,
      verbatim: true,
      databaseType: this.databaseType,
      confirmLabel: "Run statement",
      requestId: id,
      // Run confirms what was on screen: the same card, text, lease and pairing. A request
      // offered again is a new card that approve() would find by id. A connection switch drops
      // the card and closes this; a schema refresh changes nothing that was confirmed.
      onConfirm: () => {
        if (this.holds(card, leaseId) && card.sql === sql && active === this.activeGen) {
          void this.approve(id, "once");
        } else {
          this.reviewCard(card, "Connection or approval authority changed", false);
        }
      },
    });
  }

  // `confirmed` names the confirmation that re-entered: a write's run confirm, or the one that
  // lets an unknown statement run once. Neither stands in for the other.
  private async approve(
    id: string,
    confirmed: false | "run" | "once" = false,
    evaluation?: AutoEvaluation,
  ): Promise<void> {
    const card = this.cards.find((c) => c.id === id);
    if (card?.state !== "ready" || card.authorityLost) {
      return;
    }
    // The setting can change during checkConnection. Never skip a confirm the click relied on.
    const confirmWrites = this.settingsStore.get().confirmWrites;
    if (
      !confirmed &&
      !evaluation &&
      !card.endSeen &&
      runsDirectly(this.gateFor(card).cls, confirmWrites)
    ) {
      return;
    }
    if (!evaluation && this.autoCard === card) this.autoAbort?.abort();
    // this.autoAbort moves on to the next read's evaluation once this card is reserved, so
    // keep the signal of the evaluation that cleared this one.
    const autoSignal = evaluation ? this.autoAbort?.signal : undefined;
    // The rule in force as the decision is taken; a change since bumps the generation too.
    const rule = evaluation ? this.autoRule : undefined;
    const gen = this.connGeneration;
    const active = this.activeGen;
    const auto = this.autoGeneration;
    const hold = this.holdGeneration;
    const lease = card.leaseId;
    const sql = card.sql;
    const load = card.load;
    const valid = () =>
      gen === this.connGeneration &&
      active === this.activeGen &&
      this.cards.includes(card) &&
      !card.authorityLost &&
      card.leaseId === lease &&
      card.sql === sql &&
      card.expiresAt > Date.now() &&
      card.leaseExpiresAt > Date.now() &&
      (!evaluation ||
        (this.autoEnabled &&
          card.load === load &&
          auto === this.autoGeneration &&
          hold === this.holdGeneration &&
          !autoSignal?.aborted &&
          rule !== undefined &&
          currentEvaluation(evaluation, rule)));
    // Reserve synchronously, before the host round-trip, for both approval sources.
    card.executionNotice = undefined;
    this.setCardState(id, "approving");
    if (!(await this.checkConnection()) || !valid()) {
      this.reviewCard(card, "Connection or approval authority changed", Boolean(evaluation));
      return;
    }
    // SAFETY-CRITICAL: the real gate. Never run a statement the armed mode cannot
    // approve, nor a blocked (empty or multi-statement) one. An automatic approval is judged at
    // Read whatever is armed (`ceiling`).
    const verdict = classifyQuery(card.sql, this.databaseType);
    const mode = ceiling(this.mode, Boolean(evaluation));
    // Auto mode decides nothing about what its ceiling does not permit (a blocked statement, an
    // unread one, anything but a read): it hands it back to a person, neither approved nor refused.
    if (evaluation && !permits(verdict, mode)) {
      this.reviewCard(card, "A parsed single read is required");
      return;
    }
    const once = confirmed === "once" && !evaluation;
    if (verdict.class === "unknown" && !verdict.blocked && !once) {
      this.setCardState(id, "ready");
      this.confirmOnce(card);
      return;
    }
    if (!permits(verdict, mode, once)) {
      const reason = this.modeBlockReason(verdict.blocked, verdict.class);
      const recorded = await this.postResult(card, {
        status: "rejected",
        reason,
        declinedBy: "gate",
      });
      if (this.holds(card, lease)) {
        this.finish(id, "rejected", "blocked", { reason, declinedBy: "gate", recorded });
      } else {
        this.reviewCard(card, "Connection or approval authority changed", Boolean(evaluation));
      }
      return;
    }
    // Second gate: an opt-out double-confirmation before a write or destructive runs.
    // Reads never prompt. The confirm re-enters approve() with confirmed="run", which
    // re-runs every check above (connection, lease, mode) against live state.
    if (
      confirmed !== "run" &&
      (verdict.class === "write" || verdict.class === "destructive") &&
      (confirmWrites || this.settingsStore.get().confirmWrites)
    ) {
      this.setCardState(id, "ready");
      const destructive = verdict.class === "destructive";
      // The operation names the title and the button; the sentence says what it does to which
      // table on which database, before the tables it touches and its SQL.
      const receipt = statementReceipt(card.sql, this.databaseType);
      const op = receipt?.op;
      this.confirmModal.open({
        tone: destructive ? "destructive" : "write",
        heading: op
          ? `Run this ${op}?`
          : destructive
            ? "Run this destructive statement?"
            : "Run this write?",
        body: "",
        facts: {
          sentence: runSentence(receipt, connTag(this.connectionName), destructive),
          matrix: accessMatrix(card.sql, this.databaseType, verdict.class, card.schema),
        },
        sql: card.sql,
        schema: card.schema ?? undefined,
        databaseType: this.databaseType,
        confirmLabel: op ? `Run ${op}` : destructive ? "Run destructive" : "Run write",
        requestId: id,
        onConfirm: () => void this.approve(id, "run"),
      });
      return;
    }
    card.approval = {
      source: evaluation ? "automatic" : "human",
      evaluation: evaluation ?? card.evaluation,
    };
    // If the broker refuses the executing transition (the request was cancelled,
    // or the lease was lost), do not run the query: its result could never be
    // delivered, and the human approval no longer maps to a live proposal.
    // Nothing bounds an unknown statement below the strictest class.
    const access = verdict.class === "unknown" ? "destructive" : verdict.class;
    const attemptId = await this.postExecuting(card, access, sql);
    if (!attemptId) {
      if (this.holds(card, lease)) this.finish(id, "failed", "lease lost");
      else this.reviewCard(card, "Connection or approval authority changed", Boolean(evaluation));
      return;
    }
    // Final anti-race guard: the connection poll is throttled, so a switch during the
    // postExecuting round-trip could go unseen; re-read live before touching the DB.
    const connected = await this.checkConnection();
    const finalVerdict = classifyQuery(card.sql, this.databaseType);
    if (
      !connected ||
      !valid() ||
      !permits(finalVerdict, ceiling(this.mode, Boolean(evaluation)), once)
    ) {
      try {
        if (!(await this.execution.withdraw({ attemptId }))) card.authorityLost = true;
      } catch {
        card.authorityLost = true;
      }
      // Withdrawn, the request is leased again: the broker keeps these flags until the next
      // decision posts its own, and an expiry or cancellation before then keeps them for good.
      if (card.decisionSensitivity) card.decisionSensitivity.standing = false;
      this.reviewCard(
        card,
        "Execution stopped before SQL ran. Approval authority changed",
        Boolean(evaluation),
      );
      return;
    }
    const run = this.startRun(attemptId);
    card.run = run;
    this.setCardState(id, "executing");
    if (!evaluation) this.advanceQueue(card);
    try {
      // A person's write may change the catalog an evaluation read: Auto mode waits for it.
      if (!evaluation && verdict.class !== "read") {
        card.holdsAuto = true;
        this.holdAuto();
      }
      const { rows, fields, affectedRows, truncated } = await this.execution
        .run({ attemptId, stoppable: !run.unavailable })
        .finally(() => {
          run.ended = true;
          if (card.holdsAuto) {
            card.holdsAuto = undefined;
            void this.evaluateNext();
          }
        });
      // A switch drops the cards, so never deliver rows to an old proposal; a schema change
      // bumps connGeneration but keeps them, and must not strand this card running.
      if (!this.cards.includes(card) || active !== this.activeGen) {
        return;
      }
      // Only a write answers "how many rows did this change". On a read most drivers report 0,
      // which would read as an answer instead of a non-answer, and an unknown one may be a read.
      const changed =
        verdict.class === "write" || verdict.class === "destructive" ? affectedRows : undefined;
      // What the agent receives is also what the history keeps, with the true count when known.
      const forAgent = capResult(rows, fields, undefined, undefined, changed, truncated === true);
      // Sealed while still executing, so the lease keeps renewing however long sealing takes.
      // The kept copy rides with the decision; failing to seal it never holds back the rows.
      const archive = canEncrypt()
        ? await this.archive.seal(forAgent, id).catch((err: unknown) => {
            host.log.error(err instanceof Error ? err : String(err));
            return undefined;
          })
        : undefined;
      if (!this.cards.includes(card) || active !== this.activeGen) {
        return;
      }
      this.setCardState(id, "posting");
      const posted = await this.postResult(card, {
        status: "approved",
        rows: forAgent.rows,
        fields: forAgent.fields,
        truncated: forAgent.truncated,
        ...(forAgent.rowCount === null ? {} : { rowCount: forAgent.rowCount }),
        ...(changed !== undefined ? { affectedRows: changed } : {}),
        ...(archive ? { archive } : {}),
      });
      // The rows already ran on the live database; if the outcome never reached the
      // broker the agent cannot see them, so record a failure rather than a false approve.
      if (!posted) {
        this.finish(id, "failed", NOT_DELIVERED_NOTE);
        return;
      }
      // A write reports what it changed, a read what it returned, and a write that also
      // returns rows says both.
      const note = countsLabel({ rowCount: forAgent.rowCount, affectedRows: changed });
      this.finish(id, "approved", note, {
        result: forAgent,
        recorded: true,
        kept: Boolean(archive),
      });
    } catch (err) {
      const message = stopNote(run, err instanceof Error ? err.message : String(err));
      // The failure may be the connection itself: check on the next tick, not in 15 s.
      this.nextCheckAt = 0;
      const recorded = await this.postResult(card, { status: "approved", error: message });
      this.finish(id, "failed", "query failed", { reason: message, recorded });
    }
  }

  // Decided here, after the final guard, from the connection and server version the core
  // accepted: the host tags and stops the run, the core decides whether Stop is offered.
  private startRun(attemptId: string): RunState {
    const type = this.conn?.databaseType ?? "";
    const run: RunState = {
      attemptId,
      startedAt: Date.now(),
      limitMs: (this.settingsStore.get().autoStopMinutes ?? 0) * 60_000,
      ended: false,
    };
    const unavailable = stopUnavailable(type, this.conn?.readOnly ?? false, this.serverVersion);
    if (unavailable) run.unavailable = unavailable;
    return run;
  }

  // The operator's click or the auto-stop limit. The first request is the one reported.
  private requestStop(card: Card, by: "operator" | "limit"): void {
    const run = card.run;
    if (
      card.state !== "executing" ||
      !run ||
      run.unavailable ||
      run.ended ||
      !this.cards.includes(card)
    ) {
      return;
    }
    if (run.stop && (run.stop.state !== "idle" || run.stop.inFlight)) return;
    if (run.stop) {
      Object.assign(run.stop, { state: "pending", attempts: 0, error: undefined });
    } else {
      run.stop = {
        by,
        atMs: Date.now() - run.startedAt,
        state: "pending",
        inFlight: false,
        attempts: 0,
      };
    }
    this.renderQueue(card.id);
    void this.sendStop(card);
  }

  // At most one stop request in flight per card; "not found yet" is retried by the tick.
  private async sendStop(card: Card): Promise<void> {
    const run = card.run;
    const stop = run?.stop;
    if (!run || run.unavailable || !stop || stop.state !== "pending" || stop.inFlight) return;
    if (run.ended || !this.cards.includes(card)) return;
    const gen = this.connGeneration;
    const active = this.activeGen;
    stop.inFlight = true;
    stop.attempts++;
    let outcome: StopOutcome;
    try {
      outcome = await this.execution.stop({ attemptId: run.attemptId });
    } catch (err) {
      outcome = { kind: "error", message: runErrorText(err) };
    }
    stop.inFlight = false;
    // A switched connection or a query that already settled makes the answer moot.
    if (
      gen !== this.connGeneration ||
      active !== this.activeGen ||
      !this.cards.includes(card) ||
      card.run !== run ||
      run.ended ||
      stop.state !== "pending"
    ) {
      return;
    }
    if (outcome.kind === "sent") {
      stop.state = "sent";
      stop.sentAt = Date.now();
    } else if (outcome.kind === "error") {
      stop.state = "idle";
      stop.error = outcome.message;
    } else if (stop.attempts >= STOP_ATTEMPTS) {
      stop.state = "idle";
      stop.error = "The running query was not found in the database's activity";
    } else {
      return;
    }
    this.renderQueue(card.id);
  }

  private tickRuns(now: number): void {
    for (const card of [...this.cards]) {
      const run = card.state === "executing" ? card.run : undefined;
      if (!run || run.ended) continue;
      const elapsed = now - run.startedAt;
      const stop = run.stop;
      if (!run.unavailable && run.limitMs && !stop && elapsed >= run.limitMs) {
        this.requestStop(card, "limit");
        continue;
      }
      if (stop?.state === "pending" && !stop.inFlight) void this.sendStop(card);
      // An accepted cancel normally ends the query at once; if it did not, let the
      // operator try again rather than leave Stop disabled for the rest of the run.
      if (stop?.state === "sent" && now - (stop.sentAt ?? now) >= STOP_RETRY_MS) {
        stop.state = "idle";
        this.renderQueue(card.id);
      }
      const rowClock = this.root.querySelector<HTMLElement>(`[data-run="${card.id}"]`);
      if (rowClock) {
        rowClock.textContent = clock(elapsed);
        rowClock.classList.toggle("long", elapsed >= LONG_RUN_MS);
      }
      const el = this.root.querySelector<HTMLElement>(`[data-card="${card.id}"]`);
      if (!el) continue;
      el.classList.toggle("long", elapsed >= LONG_RUN_MS);
      const elapsedEl = el.querySelector<HTMLElement>(".run-clock");
      if (elapsedEl) elapsedEl.textContent = clock(elapsed);
      const leftEl = el.querySelector<HTMLElement>(".autostop-clock");
      if (leftEl) leftEl.textContent = clock(run.limitMs - elapsed);
    }
  }

  private async reject(id: string, reason?: string): Promise<void> {
    const card = this.cards.find((c) => c.id === id);
    if (card?.state !== "ready") {
      return;
    }
    if (this.autoCard === card) this.autoAbort?.abort();
    // The deny-with-reason form passes the human note here; it goes to the agent
    // and is reflected back into the history row. A plain decline carries no note: the
    // state already says a human declined, and a placeholder would sit in the audit
    // record for good.
    const custom = reason?.trim();
    // Only a card that showed a Heavy query alert sends hints: on any other decline they would
    // read as the reason, which the human never gave. The hints come from the SQL text alone.
    const hints = card.loadResult?.heavy ? planLoad(card.sql, this.databaseType).hints : [];
    const sent = agentMessage(custom, hints);
    const lease = card.leaseId;
    this.setCardState(id, "rejecting");
    const recorded = await this.postResult(card, {
      status: "rejected",
      reason: sent,
      declinedBy: "human",
      // Lets both lists tell your words apart from load check hints sent alone.
      ...(custom ? { reasonTyped: true } : {}),
    });
    // Re-leased meanwhile, the decline went out under the old lease and was refused: the card
    // waits for a decision again. Dropped, it is no longer this tab's to end.
    if (!this.holds(card, lease)) {
      if (this.cards.includes(card)) this.setCardState(id, "ready");
      return;
    }
    this.finish(id, "rejected", "declined", {
      reason: custom || undefined,
      declinedBy: "human",
      recorded,
      sent: recorded ? sent : undefined,
    });
  }

  // Swap only this card's action row in place (no renderQueue) so the lease
  // countdown, copy button, and schema annotation survive the reveal.
  private openDeny(id: string): void {
    const card = this.cards.find((c) => c.id === id);
    // Guard the draft too: a form already open must not re-open into a nested one.
    if (card?.state !== "ready" || this.denyDrafts.has(id)) {
      return;
    }
    this.denyDrafts.set(id, "");
    const actions = this.root.querySelector<HTMLElement>(`[data-card="${id}"] .actions`);
    if (!actions) {
      return;
    }
    actions.outerHTML = readyActions(id, this.gateFor(card), this.denyDrafts, card.expiresAt);
    this.root.querySelector<HTMLInputElement>(`[data-card="${id}"] .deny-reason`)?.focus();
  }

  private confirmDeny(id: string): void {
    const reason = this.root
      .querySelector<HTMLInputElement>(`[data-card="${id}"] .deny-reason`)
      ?.value.trim();
    this.denyDrafts.delete(id);
    // Empty note means a plain decline, with no reason attached; never send "".
    void this.reject(id, reason || undefined);
  }

  private closeDeny(id: string): void {
    const card = this.cards.find((c) => c.id === id);
    const actions = this.root.querySelector<HTMLElement>(`[data-card="${id}"] .actions`);
    this.denyDrafts.delete(id);
    if (!card || !actions) {
      return;
    }
    actions.outerHTML = readyActions(id, this.gateFor(card), this.denyDrafts, card.expiresAt);
    this.root.querySelector<HTMLButtonElement>(`[data-card="${id}"] .deny-open`)?.focus();
  }

  // The armed-mode verdict for one card, matching what the queue renders.
  private gateFor(card: Card): CardGate {
    return cardGateFor(
      card,
      this.databaseType,
      this.mode,
      this.connectionReadOnly(),
      this.settingsStore.get().confirmWrites,
    );
  }

  private modeBlockReason(blocked: boolean, cls: RiskClass): string {
    if (blocked) {
      return "Blocked: only a single statement can be approved.";
    }
    return cls === "destructive"
      ? "Blocked: destructive mode is not armed."
      : "Blocked: write mode is not armed.";
  }

  // Frozen as the decision is recorded, never awaited: the card's schema analysis if it has
  // finished, else what the SQL text alone shows (none when it will not parse).
  private sensitivity(card: Card): SensitivityRecord | undefined {
    return card.sensitivity ?? this.textSensitivity(card);
  }

  private textSensitivity(card: Card): SensitivityRecord | undefined {
    return recordedSensitivity(textSchema(card.sql, this.databaseType));
  }

  // Sticky, like the broker's record of it: the alert a decision was taken under stays recorded.
  private flagHeavy(card: Card): true | undefined {
    if (card.loadResult?.heavy) card.flaggedHeavy = true;
    return card.flaggedHeavy;
  }

  // The attempt the host reserved, or undefined when the host or the broker refused it.
  private async postExecuting(
    card: Card,
    access?: AccessMode,
    sql = card.sql,
  ): Promise<string | undefined> {
    try {
      card.decisionSensitivity = { value: this.sensitivity(card), standing: true };
      const commit = await this.execution.commit({
        requestId: card.id,
        leaseId: card.leaseId,
        sql,
        access,
        approval: card.approval,
        sensitivity: card.decisionSensitivity.value,
        heavy: this.flagHeavy(card),
      });
      return commit.ok ? commit.attemptId : undefined;
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
      return undefined;
    }
  }

  // What Auto mode did with a read it did not approve itself. It rides every result so the
  // audit trail can still say, later, whether anything ever left this machine.
  private autoHold(card: Card): AutoHold | undefined {
    // A read a person's write cut off waits unlabelled; decided by hand, it still says it was sent.
    const status =
      card.autoStatus ?? (card.autoSent ? "Evaluation cancelled or authority changed" : undefined);
    if (!status || status === AUTO_APPROVED) {
      return undefined;
    }
    const reason = status.replace(/^Needs review:\s*/, "");
    // A refusal is the evaluation record itself; a later hold, even after a favourable
    // evaluation, is a fact of its own and rides along with it.
    if (card.evaluation && reason === refusalReason(card.evaluation)) {
      return undefined;
    }
    if (!card.autoSent) return { sent: false, reason: reason.slice(0, 200) };
    return {
      sent: true,
      reason: reason.slice(0, 200),
      ...(card.autoFailure ? { failure: card.autoFailure } : {}),
      ...(card.autoModel ? { model: card.autoModel } : {}),
    };
  }

  private async postResult(card: Card, body: Record<string, unknown>): Promise<boolean> {
    try {
      // While an /executing snapshot stands the broker keeps it; otherwise this one applies.
      if (!card.decisionSensitivity?.standing) {
        card.decisionSensitivity = { value: this.sensitivity(card), standing: true };
      }
      return await this.broker.result(card.id, card.leaseId, {
        ...body,
        // The outcome of a run settles only the reservation it ran under.
        ...(card.run ? { attemptId: card.run.attemptId } : {}),
        autoHold: this.autoHold(card),
        sensitivity: card.decisionSensitivity.value,
        heavy: this.flagHeavy(card),
      });
    } catch (err) {
      host.log.error(err instanceof Error ? err : String(err));
      return false;
    }
  }

  // After an await, the same request id can be on a fresh card under a fresh lease (dropped on a
  // hand-over, offered again on the way back): an ending decided for the old one is not for it.
  private holds(card: Card, lease: string): boolean {
    return this.cards.includes(card) && card.leaseId === lease;
  }

  private drop(id: string): void {
    this.confirmModal.dismissFor(id);
    this.denyDrafts.delete(id);
    const index = this.cards.findIndex((c) => c.id === id);
    if (index !== -1) {
      this.cards.splice(index, 1);
      this.renderQueue(id);
    }
  }

  private advanceQueue(card: Card): void {
    if (
      this.tab !== "queue" ||
      this.selection.queue?.kind !== "card" ||
      this.selection.queue.id !== card.id
    )
      return;
    const inbox = this.root.querySelector<HTMLElement>("#inbox");
    if (inbox?.getAttribute("data-show") === "list") return;

    const i = this.cards.indexOf(card);
    const next = [...this.cards.slice(i + 1), ...this.cards.slice(0, i)].find((c) =>
      this.waitsForHuman(c),
    );
    if (!next) return;

    // Keep focus on an overlay or another row. Never carry the old SQL's scroll into the next review.
    const focused = inbox ? document.activeElement : null;
    const detail = inbox?.querySelector<HTMLElement>("#detailBody");
    const follow =
      inbox &&
      (!focused ||
        focused === document.body ||
        (focused as HTMLElement).dataset?.row === card.id ||
        detail?.contains(focused));
    if (detail) detail.scrollTop = 0;
    this.select({ kind: "card", id: next.id }, false);
    if (follow) this.focusSelectedRow();
  }

  private finish(
    id: string,
    status: "approved" | "rejected" | "failed" | "expired",
    note: string,
    {
      result,
      reason,
      declinedBy,
      recorded = false,
      kept = false,
      sent,
      autoDenied = false,
    }: Finished = {},
  ): void {
    const card = this.cards.find((c) => c.id === id);
    if (!card) {
      return;
    }
    // At once, not after the row's exit: the confirm must not outlive what it asks about.
    this.confirmModal.dismissFor(id);
    const el = this.root.querySelector<HTMLElement>(`[data-row="${id}"]`);
    // A custom reason replaces the terse default label; the row and the detail both read
    // HistItem.note, so nothing here is hardcoded.
    const displayNote = reason?.trim() || note;
    const generation = this.connGeneration;
    const lease = card.leaseId;
    const commit = () => {
      if (generation !== this.connGeneration || !this.cards.includes(card)) return;
      // Claimed again during the exit, under a new lease: this ending was not for it.
      if (card.leaseId !== lease) {
        card.state = "ready";
        this.renderQueue(id);
        return;
      }
      const item: HistItem = {
        id,
        status,
        note: displayNote,
        outcome: note,
        ...(status === "rejected" && reason?.trim() ? { reason: reason.trim() } : {}),
        ...(status === "rejected" && declinedBy ? { declinedBy } : {}),
        sql: card.sql,
        resolvedAt: Date.now(),
        connection: this.connectionName || null,
        session: card.session,
        intent: card.intent,
        result,
        approval: card.approval,
        evaluation: card.evaluation,
        autoHold: this.autoHold(card),
        ...(sent ? { sent } : {}),
        ...(autoDenied ? { autoDenied: true } : {}),
        ...(card.flaggedHeavy ? { heavy: true } : {}),
        // The broker's snapshot for this decision; with none posted (an expiry), what the trail
        // falls back to: the SQL text alone.
        sensitivity: card.decisionSensitivity
          ? card.decisionSensitivity.value
          : this.textSensitivity(card),
      };
      // Another request may have arrived while the last approval was running.
      if (
        recorded &&
        ((status === "rejected" && !autoDenied) ||
          (status === "approved" && card.approval?.source === "human"))
      ) {
        this.advanceQueue(card);
      }
      // The selection holds the item itself, rows included, so it outlives the Recently resolved cap.
      const open = this.selection.queue?.kind === "card" && this.selection.queue.id === id;
      if (open) this.selection.queue = { kind: "hist", id, item };
      // Listed at once when the server acknowledged it, as metadata only: the rows stay with the
      // open pane, and anything else reopens from the kept copy. So is an ending the database
      // answered but the server never heard of, which this tab knows better than its later record.
      // Any other unacknowledged ending stays in the open pane until the server's record replaces it.
      if (!recorded) this.unrecorded.add(item);
      const answered = note === NOT_DELIVERED_NOTE || note === "query failed";
      if (recorded || answered) {
        // Without its rows, a cut copy would claim none were sent: the kept copy tells the cut.
        const rowless = item.result && {
          ...item.result,
          fields: [],
          rows: [],
          truncated: false,
        };
        const listed = { ...item, result: rowless, ...(kept ? { kept: true } : {}) };
        if (!recorded) this.unrecorded.add(listed);
        this.decided.unshift(listed);
        this.decided.length = Math.min(
          this.decided.length,
          this.settingsStore.get().recentlyResolved,
        );
      }
      // Dropped once its outcome row exists, so the rebuild hands a focused row to that row.
      this.drop(id);
      void this.refreshRecent();
      if (open && this.tab === "queue") {
        // The Audit Trail's open entry, if that tab shows, keeps its grid's sort and page.
        this.renderSelection(true);
      }
    };
    if (el && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.classList.add("leaving");
      window.setTimeout(commit, 200);
    } else {
      commit();
    }
  }

  // The check says the statement is on the clipboard, so it waits for the write: after a refused
  // one, the reviewer would paste the statement copied before.
  private async copySql(el: HTMLElement): Promise<void> {
    const sql = el.dataset.copySql;
    if (!sql) {
      return;
    }
    try {
      await host.clipboard.writeText({ text: JSON.parse(sql) });
    } catch {
      return;
    }
    el.classList.add("copied");
    el.innerHTML = checkIcon;
    window.setTimeout(() => {
      el.classList.remove("copied");
      el.innerHTML = copyIcon;
    }, 1200);
  }
}
