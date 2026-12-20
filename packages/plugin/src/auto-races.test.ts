import type { AutoEvaluation } from "@gatekeeper/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card } from "../../ui/src/types";

const { connection, query, storageRead, storageWrite } = vi.hoisted(() => ({
  connection: vi.fn(),
  query: vi.fn(),
  storageRead: vi.fn(),
  storageWrite: vi.fn(),
}));
vi.mock("@beekeeperstudio/plugin", () => ({
  getConnectionInfo: connection,
  runQuery: query,
  appStorage: { getItem: storageRead, setItem: storageWrite },
  log: { error: vi.fn() },
  addNotificationListener: vi.fn(),
  broadcast: {},
  clipboard: {},
  getColumns: vi.fn(),
  openExternal: vi.fn(),
  setTabTitle: vi.fn(),
}));
vi.mock("./anim", () => ({ enter: vi.fn(), reveal: vi.fn(), pulse: vi.fn() }));

import { log } from "@beekeeperstudio/plugin";
import { AUTO_MODEL, AUTO_THRESHOLDS as PLUGIN_CUTOFFS } from "../../sql/src/auto";
import type { LoadResult } from "../../sql/src/load";
import { activeEvaluator, DEFAULT_SETTINGS, settingsFor } from "../../ui/src/evaluator";
import { AUTO_APPROVED } from "../../ui/src/render/auto";
import { AUTO_EVALUATING, cardHtml } from "../../ui/src/render/queue";
import { SchemaAnnotator } from "./annotate";
import { Gatekeeper } from "./app";
import { sqlCatalog, sqlExecution } from "./host/sql";
import { EvaluatorFailure } from "./net/broker";
import { ConfirmModal } from "./render/confirm";
import { catalogRows } from "./sql/pg/catalog-fixture";
import { planRead } from "./sql/read-analysis";

// A stand-in enable button: the busy flag is the only DOM state toggleAuto keeps on it.
function control() {
  const attrs = new Map<string, string>();
  return {
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => attrs.set(name, value),
    removeAttribute: (name: string) => attrs.delete(name),
  };
}

const LIGHT: LoadResult = { lines: [], notes: [], estimates: [], heavy: false, complete: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

// The broker's answer to a reservation: the attempt a result names, and the lease deadline.
let reservations = 0;
function reserved() {
  reservations++;
  return { attemptId: `attempt_${reservations}`, leaseExpiresAt: Date.now() + 60_000 };
}
type Reserved = ReturnType<typeof reserved>;

// On a stoppable connection the approved statement leaves behind a comment tag
// (sql/stop.ts); what follows the tag must still be the statement, byte for byte.
const TAG = /^\/\* gatekeeper (req_[0-9a-f]{12} )?[0-9a-f]{12} \*\/ /;
function untag(sent: string): string {
  return sent.replace(TAG, "");
}
function executed(sql: string) {
  return expect.toSatisfy(
    (sent: unknown) => typeof sent === "string" && TAG.test(sent) && untag(sent) === sql,
  );
}

// A host execution over the harness broker that received the card with the text it has now.
function delivered(
  app: { broker: Parameters<typeof sqlExecution>[0]["broker"]; conn: { databaseType: string } },
  card: Card,
) {
  const execution = sqlExecution({
    broker: app.broker,
    run: query,
    engine: () => app.conn.databaseType,
  });
  execution.remember({ ...card });
  return execution;
}

function harness() {
  // Exercise the real app methods with host/network boundaries replaced, without a browser.
  const app = Object.create(Gatekeeper.prototype);
  const card: Card = {
    id: "req",
    sql: "SELECT quantity FROM public.products LIMIT 10",
    state: "ready",
    endSeen: true,
    leaseId: "lease",
    leaseExpiresAt: Date.now() + 60000,
    expiresAt: Date.now() + 60000,
    createdAt: Date.now(),
    sessionId: "session",
    session: null,
    // claim() gives every card a load check; these cards found nothing heavy.
    load: Promise.resolve(LIGHT),
    loadResult: LIGHT,
  };
  Object.assign(app, {
    cards: [card],
    denyDrafts: new Map(),
    connGeneration: 0,
    activeGen: 0,
    autoGeneration: 1,
    autoEnabled: true,
    autoKey: "synthetic-key",
    evaluator: DEFAULT_SETTINGS,
    autoRule: activeEvaluator(DEFAULT_SETTINGS),
    autoSlot: "gatekeeper.typesafe-key",
    settingsView: {
      openEvaluator: vi.fn(),
      refresh: vi.fn(),
      focus: vi.fn(),
      back: vi.fn(),
      showKey: vi.fn(),
    },
    keyOps: Promise.resolve(true),
    keySeq: 0,
    keyIssues: new Map(),
    keyLatest: new Map(),
    autoDeferred: new Set<string>(),
    autoBusy: false,
    autoRuns: 0,
    holdGeneration: 0,
    mode: "read",
    databaseType: "postgresql",
    conn: {
      id: 1,
      connectionName: "test",
      databaseType: "postgresql",
      databaseName: "test",
      schema: "public",
      readOnly: false,
    },
    root: { querySelector: () => null },
    settingsStore: { get: () => ({ confirmWrites: true }), loadedForConnection: () => true },
    confirmModal: { dismissFor: vi.fn() },
    archive: { seal: vi.fn(async () => "c2VhbGVk") },
    renderQueue: vi.fn(),
    renderAuto: vi.fn(),
    renderModeSurfaces: vi.fn(),
    renderConnLabel: vi.fn(),
    reportConnection: vi.fn(),
    finish: vi.fn((id: string) => {
      app.cards = app.cards.filter((c: Card) => c.id !== id);
    }),
    broker: {
      executing: vi.fn(async () => reserved()),
      result: vi.fn(async () => true),
      withdrawExecution: vi.fn(async () => true),
      checkEvaluator: vi.fn(async () => "valid"),
      evaluate: vi.fn(),
      renew: vi.fn(),
    },
    onConnectionSwitch: vi.fn(() => {
      app.connGeneration++;
      app.resetAuto("Connection changed");
      app.cards = [];
    }),
  });
  app.execution = delivered(app, card);
  app.serverVersion = "PostgreSQL 16.2 on x86_64-pc-linux-gnu";
  app.annotator = new SchemaAnnotator({
    databaseType: () => app.databaseType,
    generation: () => app.connGeneration,
    defaultSchema: () => "public",
    getColumns: async () => [],
    catalog: sqlCatalog(async (sql) => {
      const result = await query(sql);
      if (result.error) throw new Error("Metadata query failed");
      return result.results[0]?.rows ?? [];
    }),
  });
  return { app, card };
}

// Synthetic catalog rows for the two host metadata calls: search path, then catalog query.
function mockCatalog(sql: string, relations: Record<string, Record<string, string>>) {
  const plan = planRead(sql, "postgresql");
  if (typeof plan === "string") throw new Error(plan);
  query.mockResolvedValueOnce({
    results: [{ fields: [], rows: [{ path: '["pg_catalog","public"]' }] }],
  });
  query.mockResolvedValueOnce({ results: [{ fields: [], rows: catalogRows(plan, relations) }] });
}

function evaluation(): AutoEvaluation {
  return {
    provider: "typesafe",
    model: "jev-1.13.0",
    policy: "auto-v10",
    evaluatedAt: Date.now(),
    sqlDigest: "a".repeat(64),
    eligible: true,
    reasons: [],
    probabilities: {
      personal_disclosure: 0.001,
      secret_disclosure: 0.001,
      organization_disclosure: 0.001,
      insufficient_context: 0.001,
    },
  };
}

beforeEach(() => {
  connection.mockReset().mockResolvedValue({
    id: 1,
    connectionName: "test",
    databaseType: "postgresql",
    databaseName: "test",
    defaultSchema: "public",
    readOnlyMode: false,
  });
  query.mockReset().mockResolvedValue({ results: [{ rows: [], fields: [] }] });
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.stubGlobal("HTMLInputElement", class {});
  storageRead.mockReset();
});

describe("shared manual/automatic execution authority", () => {
  it.each([
    "UPDATE public.products SET price = price RETURNING price",
    "DELETE FROM public.companies WHERE FALSE RETURNING company_name",
    "WITH changed AS (DELETE FROM public.products RETURNING price) SELECT price FROM changed",
    "SELECT price INTO public.product_copy FROM public.products",
  ])("skips %s without annotating it or blocking a later read", async (sql) => {
    const { app, card } = harness();
    const read: Card = { ...card, id: "read", leaseId: "read-lease" };
    card.sql = sql;
    app.cards.push(read);
    app.execution = delivered(app, card);
    app.execution.remember(read);
    const inspect = vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: false,
      reasons: ["Metadata unavailable"],
    });
    await app.evaluateNext();
    expect(inspect).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith(read.sql, expect.any(Function));
    expect(card.autoAttempt).toBeUndefined();
    expect(card.autoStatus).toBeUndefined();
    expect(app.autoHold(card)).toBeUndefined();
    expect(read.autoStatus).toBe("Needs review: Metadata unavailable");
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
  it.each([
    "SELECT quantity FROM public.products WHERE sku = 'synthetic-item' ORDER BY quantity LIMIT 5",
    'SELECT "quantity" AS "Stock Value" FROM "Sales"."Products" WHERE "sku" = \'synthetic-item\' ORDER BY "Stock Value" LIMIT 5',
  ])("evaluates dependencies and executes the unchanged read: %s", async (sql) => {
    const { app, card } = harness();
    card.sql = sql;
    app.execution = delivered(app, card);
    const table = sql.includes("Sales") ? "Sales.Products" : "public.products";
    mockCatalog(sql, { [table]: { quantity: "int4", sku: "text" } });
    app.broker.evaluate.mockResolvedValue(evaluation());
    await app.evaluateNext();
    const input = app.broker.evaluate.mock.calls[0][4];
    expect(input.withheldLiterals).toBe(true);
    expect(input.sql).toContain("$1");
    expect(input.sql).not.toContain("synthetic-item");
    expect(input.dependencies.map((d: { column: string }) => d.column)).toEqual([
      "quantity",
      "sku",
    ]);
    expect(query).toHaveBeenLastCalledWith(executed(sql));
    expect(app.broker.executing).toHaveBeenCalledOnce();
  });
  it("keeps why the evaluator gave no verdict, and which model was asked, on the hold", async () => {
    const { app, card } = harness();
    const sql = "SELECT quantity FROM public.products WHERE sku = 'synthetic-item' LIMIT 5";
    card.sql = sql;
    app.execution = delivered(app, card);
    mockCatalog(sql, { "public.products": { quantity: "int4", sku: "text" } });
    app.broker.evaluate.mockRejectedValue(new EvaluatorFailure({ stage: "http", status: 401 }));
    await app.evaluateNext();
    expect(card.autoFailure).toEqual({ stage: "http", status: 401 });
    expect(app.broker.executing).not.toHaveBeenCalled();
    await app.reject(card.id);
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({
        autoHold: {
          sent: true,
          reason: "Evaluator or metadata unavailable. Approve manually",
          failure: { stage: "http", status: 401 },
          model: AUTO_MODEL,
        },
      }),
    );
  });
  // A host outside the page sends the diagnostic as data on the error, never as a class.
  it.each([
    [{ stage: "timeout" }, { stage: "timeout" }],
    [{ stage: "teapot", status: 418 }, undefined],
  ])("reads the diagnostic %o from the error's data", async (failure, recorded) => {
    const { app, card } = harness();
    const sql = "SELECT quantity FROM public.products WHERE sku = 'synthetic-item' LIMIT 5";
    card.sql = sql;
    mockCatalog(sql, { "public.products": { quantity: "int4", sku: "text" } });
    app.broker.evaluate.mockRejectedValue(
      Object.assign(new Error("Evaluator unavailable"), { failure }),
    );
    await app.evaluateNext();
    expect(card.autoFailure).toEqual(recorded);
    expect(card.autoStatus).toBe(
      "Needs review: Evaluator or metadata unavailable. Approve manually",
    );
  });
  it("calls an answer this plugin cannot use an invalid answer, not a refusal", async () => {
    const { app, card } = harness();
    const sql = "SELECT quantity FROM public.products WHERE sku = 'synthetic-item' LIMIT 5";
    card.sql = sql;
    app.execution = delivered(app, card);
    mockCatalog(sql, { "public.products": { quantity: "int4", sku: "text" } });
    app.broker.evaluate.mockResolvedValue({ ...evaluation(), model: "jev-latest" });
    await app.evaluateNext();
    expect(card.autoFailure).toEqual({ stage: "response" });
    expect(card.evaluation).toBeUndefined();
    expect(app.broker.executing).not.toHaveBeenCalled();
  });
  it.each(["disable", "lease", "reject", "schema"])(
    "stops joined-source inspection after %s while metadata is pending",
    async (change) => {
      const { app, card } = harness();
      card.sql = "SELECT p.quantity FROM public.products p JOIN public.rates r ON p.sku = r.sku";
      app.execution = delivered(app, card);
      const gate = deferred<{ results: { rows: Record<string, unknown>[]; fields: [] }[] }>();
      query.mockReturnValueOnce(gate.promise);
      const pending = app.evaluateNext();
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
      if (change === "disable") app.resetAuto("Auto mode disabled");
      if (change === "lease") card.authorityLost = true;
      if (change === "reject") await app.reject(card.id);
      if (change === "schema") app.annotator.clearCache();
      gate.resolve({ results: [{ rows: [], fields: [] }] });
      await pending;
      expect(query).toHaveBeenCalledOnce();
      expect(app.broker.evaluate).not.toHaveBeenCalled();
      expect(app.broker.executing).not.toHaveBeenCalled();
    },
  );
  it("sends inspected JSON paths to the evaluator and executes only the original SQL", async () => {
    const { app, card } = harness();
    const sql =
      "SELECT jsonb_typeof(metadata) AS kind, metadata #>> '{levels,status}' AS status FROM public.records WHERE id = 'synthetic-id'";
    card.sql = sql;
    app.execution = delivered(app, card);
    mockCatalog(sql, { "public.records": { metadata: "jsonb", id: "text" } });
    app.broker.evaluate.mockResolvedValue(evaluation());
    await app.evaluateNext();
    expect(query.mock.calls[1][0]).toContain("E'jsonb_typeof'");
    const input = app.broker.evaluate.mock.calls[0][4];
    expect(input.sql).toContain("'{levels,status}'");
    expect(input.sql).not.toContain("synthetic-id");
    expect(input.dependencies).toContainEqual({
      schema: "public",
      table: "records",
      column: "metadata",
      type: "jsonb",
      usage: "output",
    });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(executed(sql));
    expect(app.broker.executing).toHaveBeenCalledOnce();
  });
  it("inspects correlated reporting sources before evaluation and runs the original SQL", async () => {
    const { app, card } = harness();
    const sql = `SELECT o.kind,
      count(*) FILTER (WHERE o."createdAt" >= timestamptz '2026-01-01 00:00:00+00') AS recent,
      min(o."createdAt")::date AS oldest
      FROM public.orders o JOIN public.accounts a ON a.id = o.account_id
      WHERE a.provider = 'synthetic-provider'
      AND NOT EXISTS (SELECT 1 FROM public.attempts t WHERE t.order_id = o.id)
      GROUP BY o.kind`;
    card.sql = sql;
    app.execution = delivered(app, card);
    mockCatalog(sql, {
      "public.orders": { kind: "text", createdAt: "timestamptz", id: "uuid", account_id: "uuid" },
      "public.accounts": { id: "uuid", provider: "text" },
      "public.attempts": { order_id: "uuid" },
    });
    app.broker.evaluate.mockResolvedValue(evaluation());
    await app.evaluateNext();
    const input = app.broker.evaluate.mock.calls[0][4];
    expect(new Set(input.dependencies.map((d: { table: string }) => d.table))).toEqual(
      new Set(["orders", "accounts", "attempts"]),
    );
    expect(input.sql).toContain("NOT (EXISTS");
    expect(input.sql).toContain("FILTER (WHERE");
    expect(input.sql).not.toContain("2026-01-01");
    expect(input.sql).not.toContain("synthetic-provider");
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(executed(sql));
    expect(app.broker.executing).toHaveBeenCalledOnce();
  });
  it("requires metadata for every joined relation before sharing", async () => {
    const { app, card } = harness();
    card.sql = "SELECT p.quantity FROM public.products p JOIN public.rates r ON p.sku = r.sku";
    mockCatalog(card.sql, { "public.products": { quantity: "int4", sku: "text" } });
    await app.evaluateNext();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain("E'rates'");
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(card.autoStatus).toContain("Metadata unavailable");
  });
  it("disables from the marker before any asynchronous work and returns focus", () => {
    const { app } = harness();
    const focus = vi.fn();
    app.root.querySelector = () => ({ focus });
    app.autoAbort = new AbortController();
    const generation = app.autoGeneration;
    void app.toggleAuto({ closest: () => ({}) });
    expect(app.autoEnabled).toBe(false);
    expect(app.autoAbort.signal.aborted).toBe(true);
    expect(app.autoGeneration).toBe(generation + 1);
    expect(app.mode).toBe("read");
    expect(focus).toHaveBeenCalledOnce();
  });
  it("opens the evaluator page on the key without enabling when no key is saved", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    storageRead.mockResolvedValue(null);
    await app.toggleAuto({ ...control(), closest: () => ({ querySelector: () => null }) });
    expect(app.settingsView.openEvaluator).toHaveBeenCalledWith("autoKey");
    expect(app.autoEnabled).toBe(false);
    expect(app.broker.evaluate).not.toHaveBeenCalled();
  });
  it("opens the evaluator page on the first empty cutoff, with no word and no check", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.evaluator = { ...settingsFor("custom", "kev-4b"), baseUrl: "http://127.0.0.1:8080" };
    await app.toggleAuto({ ...control(), closest: () => ({ querySelector: () => null }) });
    expect(app.settingsView.openEvaluator).toHaveBeenCalledWith("evCut-personal_disclosure");
    expect(app.broker.checkEvaluator).not.toHaveBeenCalled();
    expect(app.autoEnabled).toBe(false);
  });
  it("checks the saved key with the evaluator before enabling from the popover", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.cards = [];
    storageRead.mockResolvedValue("saved-key");
    app.confirmModal = { cancel: vi.fn() };
    const message = { textContent: "", dataset: {} };
    const popover = { ...control(), closest: () => ({ querySelector: () => message }) };
    app.broker.checkEvaluator.mockResolvedValueOnce("invalid");
    await app.toggleAuto(popover);
    expect(app.broker.checkEvaluator).toHaveBeenCalledWith(
      { provider: "typesafe", model: "jev-1.13.0" },
      "saved-key",
    );
    expect(app.settingsView.openEvaluator).toHaveBeenCalledWith("autoKey");
    expect(app.autoEnabled).toBe(false);
    app.broker.checkEvaluator.mockResolvedValueOnce("outdated");
    await app.toggleAuto(popover);
    expect(app.autoEnabled).toBe(false);
    expect(message.textContent).toBe("Gatekeeper version mismatch.");
    app.broker.checkEvaluator.mockResolvedValueOnce("unavailable");
    await app.toggleAuto(popover);
    expect(app.settingsView.openEvaluator).toHaveBeenCalledOnce();
    expect(app.autoEnabled).toBe(false);
    await app.toggleAuto(popover);
    expect(app.autoEnabled).toBe(true);
    expect(app.autoKey).toBe("saved-key");
    expect(app.autoRule).toEqual(activeEvaluator(DEFAULT_SETTINGS));
  });
  it("waits for the connection's preferences before enabling, so auto-deny is never skipped", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.cards = [];
    storageRead.mockResolvedValue("saved-key");
    app.confirmModal = { cancel: vi.fn() };
    // A connection switch started loading "test"'s preferences; get() still holds the previous one's.
    let loaded = false;
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy: false }),
      loadedForConnection: (name: string) => loaded && name === "test",
    };
    const message = { textContent: "", dataset: {} };
    const popover = {
      ...control(),
      closest: () => ({
        querySelector: (sel: string) => (sel === "[data-auto-message]" ? message : null),
      }),
    };
    await app.toggleAuto(popover);
    expect(app.autoEnabled).toBe(false);
    expect(message.textContent).toBe("This connection's settings are still loading. Try again.");
    loaded = true;
    await app.toggleAuto(popover);
    expect(app.autoEnabled).toBe(true);
  });
  it("does not open the evaluator page for a stale credential lookup", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    const gate = deferred<null>();
    storageRead.mockReturnValue(gate.promise);
    const pending = app.toggleAuto({
      ...control(),
      closest: () => ({ querySelector: () => null }),
    });
    app.resetAuto("Connection changed");
    gate.resolve(null);
    await pending;
    expect(app.settingsView.openEvaluator).not.toHaveBeenCalled();
    expect(app.autoEnabled).toBe(false);
  });
  it("never enables under an evaluator changed during its check", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    app.confirmModal = { cancel: vi.fn() };
    storageRead.mockResolvedValue("saved-key");
    const verdict = deferred<string>();
    app.broker.checkEvaluator.mockReturnValueOnce(verdict.promise);
    const pending = app.toggleAuto({ ...control(), closest: () => null });
    await vi.waitFor(() => expect(app.broker.checkEvaluator).toHaveBeenCalledOnce());
    app.evaluator = { ...DEFAULT_SETTINGS, builtIn: false };
    verdict.resolve("valid");
    await pending;
    expect(app.autoEnabled).toBe(false);
    expect(app.autoRule).toBeUndefined();
  });
  it("saves a replacement key while enabled and uses it for the next evaluation", async () => {
    const { app } = harness();
    storageWrite.mockReset().mockResolvedValue(undefined);
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "new-key" };
    await app.flushKey();
    expect(storageWrite).toHaveBeenCalledWith("gatekeeper.typesafe-key", "new-key", {
      encrypted: true,
    });
    expect(app.autoKey).toBe("new-key");
    storageWrite.mockClear();
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "bad key" };
    await app.flushKey();
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "" };
    await app.flushKey();
    expect(storageWrite).not.toHaveBeenCalled();
    expect(app.autoKey).toBe("new-key");
  });
  it("activates with the key a timer-started save is still writing, never the previous one", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    app.confirmModal = { cancel: vi.fn() };
    const write = deferred<void>();
    storageWrite.mockReset().mockReturnValue(write.promise);
    let stored = "old-key";
    storageRead.mockImplementation(async () => stored);
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "new-key" };
    const saving = app.flushKey();
    const enabling = app.toggleAuto({ ...control(), closest: () => null });
    await Promise.resolve();
    expect(app.broker.checkEvaluator).not.toHaveBeenCalled();
    stored = "new-key";
    write.resolve();
    await saving;
    await enabling;
    expect(app.broker.checkEvaluator).toHaveBeenCalledWith(expect.anything(), "new-key");
    expect(app.autoKey).toBe("new-key");
  });
  it("stops activation when the key on screen could not be saved", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    storageWrite.mockReset().mockRejectedValue(new Error("storage"));
    storageRead.mockResolvedValue("old-key");
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "new-key" };
    const message = { textContent: "", dataset: {} as Record<string, string> };
    await app.toggleAuto({
      ...control(),
      closest: () => ({ querySelector: () => message }),
    });
    expect(app.autoEnabled).toBe(false);
    expect(app.broker.checkEvaluator).not.toHaveBeenCalled();
    expect(message.textContent).toBe("The key could not be saved to encrypted storage.");
  });
  it("never blames one destination's failed save on another", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    app.confirmModal = { cancel: vi.fn() };
    storageWrite.mockReset().mockRejectedValueOnce(new Error("storage"));
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "new-key" };
    expect(await app.flushKey("gatekeeper.typesafe-key")).toBe("failed");
    // A keyless Custom server, cutoffs all set: its activation is judged on its own.
    app.evaluator = {
      ...settingsFor("custom", "kev-4b"),
      baseUrl: "http://127.0.0.1:8080",
      cutoffs: { ...PLUGIN_CUTOFFS },
    };
    storageRead.mockResolvedValue(null);
    await app.toggleAuto({ ...control(), closest: () => null });
    expect(app.broker.checkEvaluator).toHaveBeenCalledWith(
      { provider: "custom", model: "kev-4b", baseUrl: "http://127.0.0.1:8080" },
      "",
    );
    expect(app.autoEnabled).toBe(true);
  });
  it("remembers an invalid key the debounce already took, so activation stops on it", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    storageWrite.mockReset().mockResolvedValue(undefined);
    storageRead.mockResolvedValue("old-key");
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "bad key" };
    await app.flushKey();
    expect(storageWrite).not.toHaveBeenCalled();
    await app.toggleAuto({ ...control(), closest: () => null });
    expect(app.autoEnabled).toBe(false);
    expect(app.broker.checkEvaluator).not.toHaveBeenCalled();
    expect(app.settingsView.openEvaluator).toHaveBeenCalledWith("autoKey");
    // A valid key typed next clears it.
    app.pendingKey = { slot: "gatekeeper.typesafe-key", key: "good-key" };
    expect(await app.flushKey("gatekeeper.typesafe-key")).toBe("saved");
  });
  it("keeps an invalid key typed during an older save, until a newer edit clears it", async () => {
    const { app } = harness();
    app.autoEnabled = false;
    app.autoRule = undefined;
    const slot = "gatekeeper.typesafe-key";
    const older = deferred<void>();
    storageWrite.mockReset().mockReturnValueOnce(older.promise).mockResolvedValue(undefined);
    storageRead.mockResolvedValue("key-a");
    app.pendingKey = { slot, key: "key-a" };
    const saving = app.flushKey(slot);
    app.pendingKey = { slot, key: "bad key" };
    const invalid = app.flushKey(slot);
    older.resolve();
    await saving;
    expect(await invalid).toBe("invalid");
    await app.toggleAuto({ ...control(), closest: () => null });
    expect(app.autoEnabled).toBe(false);
    expect(app.broker.checkEvaluator).not.toHaveBeenCalled();
    // A save started after the invalid draft is newer and clears it.
    app.pendingKey = { slot, key: "key-c" };
    expect(await app.flushKey(slot)).toBe("saved");
  });
  it("orders a removal after a save still running, so the key stays removed", async () => {
    const { app } = harness();
    const custom = { ...settingsFor("custom", "kev-4b"), baseUrl: "http://127.0.0.1:8080" };
    const slot = "gatekeeper.evaluator-key.custom.http://127.0.0.1:8080";
    app.evaluator = custom;
    app.autoSlot = slot;
    app.keySaved = true;
    const first = deferred<void>();
    const writes: string[] = [];
    storageWrite.mockReset().mockImplementation(async (_slot: string, value: string) => {
      writes.push(value);
      if (value === "replacement") await first.promise;
    });
    app.pendingKey = { slot, key: "replacement" };
    const saving = app.flushKey();
    const removing = app.removeKey();
    first.resolve();
    await Promise.all([saving, removing]);
    expect(writes).toEqual(["replacement", ""]);
    expect(app.autoKey).toBe("");
    expect(app.keySaved).toBe(false);
    expect(app.settingsView.showKey).toHaveBeenLastCalledWith(false);
  });
  it("keeps a key in the slot it was typed for, whatever is chosen when it saves", async () => {
    const { app } = harness();
    storageWrite.mockReset().mockResolvedValue(undefined);
    const custom = "gatekeeper.evaluator-key.custom.http://127.0.0.1:8080";
    app.pendingKey = { slot: custom, key: "server-key" };
    await app.flushKey();
    expect(storageWrite).toHaveBeenCalledWith(custom, "server-key", { encrypted: true });
    // Auto mode runs on TypeSafe's slot: a key for another destination never becomes its key.
    expect(app.autoKey).toBe("synthetic-key");
  });
  it("turns Auto mode off at the first edit of the evaluator, before it saves", async () => {
    const { app, card } = harness();
    const answer = deferred<AutoEvaluation>();
    app.broker.evaluate.mockReturnValue(answer.promise);
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
    });
    app.checkConnection = vi.fn(async () => true);
    app.pokePoll = vi.fn();
    const evaluating = app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    app.invalidateAuto();
    answer.resolve(evaluation());
    await evaluating;
    expect(app.autoEnabled).toBe(false);
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(card.state).toBe("ready");
  });
  it("evaluates only the reads that arrive after activation", async () => {
    const { app, card } = harness();
    app.autoEnabled = false;
    app.autoBusy = false;
    app.confirmModal = { cancel: vi.fn() };
    storageRead.mockResolvedValue("saved-key");
    await app.toggleAuto({ ...control(), closest: () => ({ querySelector: () => null }) });
    expect(app.autoEnabled).toBe(true);
    expect(app.autoDeferred.has(card.id)).toBe(true);
    const later: Card = { ...card, id: "later", leaseId: "lease-later" };
    app.cards.push(later);
    app.autoBusy = false;
    await app.evaluateNext();
    // The waiting one keeps its silence and its manual controls; the fresh one is taken.
    expect(card.autoStatus).toBeUndefined();
    expect(later.autoStatus).toBeTruthy();
    app.resetAuto("Auto mode disabled");
    expect(app.autoDeferred.size).toBe(0);
  });
  it.each([
    ["SELECT 1", true],
    ["SELECT 1", false],
    ["UPDATE products SET quantity = 1", false],
    ["DELETE FROM products", false],
  ] as const)(
    "holds direct approval of %s until the end was seen (confirmWrites %s)",
    async (sql, confirmWrites) => {
      const { app, card } = harness();
      app.mode = "destructive";
      app.settingsStore.get = () => ({ confirmWrites });
      card.sql = sql;
      card.endSeen = false;
      app.execution = delivered(app, card);
      expect(app.gateFor(card).approveEnabled).toBe(false);
      await app.approve(card.id);
      expect(app.broker.executing).not.toHaveBeenCalled();
      expect(card.state).toBe("ready");
      card.endSeen = true;
      expect(app.gateFor(card).approveEnabled).toBe(true);
      await app.approve(card.id);
      expect(app.broker.executing).toHaveBeenCalledOnce();
    },
  );

  it("keeps a write's confirm when the setting changes during its connection check", async () => {
    const { app, card } = harness();
    app.mode = "write";
    card.sql = "UPDATE products SET quantity = 1";
    card.endSeen = false;
    app.confirmModal.open = vi.fn();
    const pending = app.approve(card.id);
    app.settingsStore.get = () => ({ confirmWrites: false });
    await pending;
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(app.confirmModal.open).toHaveBeenCalledOnce();
  });

  it("names the attempt it ran under in the result, and none in a decline", async () => {
    const { app, card } = harness();
    await app.approve(card.id);
    const { attemptId } = await app.broker.executing.mock.results[0].value;
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ status: "approved", attemptId });
    const declined = harness();
    await declined.app.reject(declined.card.id);
    expect(declined.app.broker.result.mock.calls[0][2]).not.toHaveProperty("attemptId");
  });
  it("leaves alone the card a refused approval's request came back on", async () => {
    const { app, card } = harness();
    const gate = deferred<Reserved | null>();
    app.broker.executing.mockReturnValue(gate.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(app.broker.executing).toHaveBeenCalledOnce());
    // Dropped on a hand-over, then offered again under a fresh lease on the way back.
    const fresh: Card = { ...card, leaseId: "lease-fresh", state: "ready" };
    app.cards = [fresh];
    gate.resolve(null);
    await pending;
    expect(app.finish).not.toHaveBeenCalled();
    expect(app.cards).toEqual([fresh]);
  });
  // The lease lapses while the call is in flight and the next poll claims the request again:
  // the real claim moves the same card to the new lease.
  it.each([
    ["a refused reservation", "SELECT quantity FROM public.products LIMIT 10", "executing"],
    ["a gate rejection", "DELETE FROM public.products", "result"],
  ] as const)("sends a card re-leased during %s back to review", async (_label, sql, route) => {
    const { app, card } = harness();
    card.sql = sql;
    const gate = deferred<null | false>();
    app.broker[route].mockReturnValueOnce(gate.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(app.broker[route]).toHaveBeenCalledOnce());
    app.claim({ ...card, leaseId: "lease-again", leaseExpiresAt: Date.now() + 120_000 });
    gate.resolve(route === "executing" ? null : false);
    await pending;
    expect(app.finish).not.toHaveBeenCalled();
    expect(app.cards).toEqual([card]);
    expect(card).toMatchObject({
      state: "ready",
      leaseId: "lease-again",
      executionNotice: "Connection or approval authority changed",
    });
    expect(query).not.toHaveBeenCalled();
  });
  it("ends a decline only for the card it was sent for", async () => {
    // Dropped at a hand-over, then offered again on a fresh card.
    const dropped = harness();
    const late = deferred<boolean>();
    dropped.app.broker.result.mockReturnValueOnce(late.promise);
    const declining = dropped.app.reject(dropped.card.id);
    const fresh: Card = { ...dropped.card, leaseId: "lease-fresh", state: "ready" };
    dropped.app.cards = [fresh];
    late.resolve(false);
    await declining;
    expect(dropped.app.finish).not.toHaveBeenCalled();
    expect(dropped.app.cards).toEqual([fresh]);
    // Re-leased on the same card: the decline went out under the old lease, so it waits again.
    const released = harness();
    const refused = deferred<boolean>();
    released.app.broker.result.mockReturnValueOnce(refused.promise);
    const again = released.app.reject(released.card.id);
    released.app.claim({
      ...released.card,
      leaseId: "lease-again",
      leaseExpiresAt: Date.now() + 120_000,
    });
    refused.resolve(false);
    await again;
    expect(released.app.finish).not.toHaveBeenCalled();
    expect(released.card).toMatchObject({ state: "ready", leaseId: "lease-again" });
  });
  it("ends nothing on a renewal answer for a card dropped meanwhile", async () => {
    const { app, card } = harness();
    const late = deferred<{ ok: false; state: string }>();
    app.broker.renew.mockReturnValueOnce(late.promise);
    const renewing = app.renew();
    const fresh: Card = { ...card, leaseId: "lease-fresh", state: "ready" };
    app.cards = [fresh];
    late.resolve({ ok: false, state: "expired" });
    await renewing;
    expect(app.finish).not.toHaveBeenCalled();
    expect(app.cards).toEqual([fresh]);
  });
  it("reserves synchronously so manual and automatic approval run only once", async () => {
    const { app, card } = harness();
    const advance = vi.spyOn(app, "advanceQueue");
    const gate = deferred<Reserved>();
    app.broker.executing.mockReturnValue(gate.promise);
    const first = app.approve(card.id, false, evaluation());
    const second = app.approve(card.id);
    await vi.waitFor(() => expect(app.broker.executing).toHaveBeenCalledTimes(1));
    gate.resolve(reserved());
    await Promise.all([first, second]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(advance).not.toHaveBeenCalled();
  });
  it.each(["disable", "takeover", "schema", "lease", "sql", "policy", "model"])(
    "stops automatic execution if %s changes during the lease transition",
    async (change) => {
      const { app, card } = harness();
      const e = evaluation();
      const gate = deferred<Reserved>();
      app.broker.executing.mockReturnValue(gate.promise);
      const pending = app.approve(card.id, false, e);
      await vi.waitFor(() => expect(app.broker.executing).toHaveBeenCalledOnce());
      if (change === "disable") app.resetAuto("Disabled");
      if (change === "takeover") app.activeGen++;
      if (change === "schema") app.connGeneration++;
      if (change === "lease") card.authorityLost = true;
      if (change === "sql") card.sql = "SELECT other FROM public.products";
      if (change === "policy") e.policy = "auto-beta-2";
      if (change === "model") Object.assign(e, { model: "jev-latest" });
      gate.resolve(reserved());
      await pending;
      expect(query).not.toHaveBeenCalled();
      expect(app.broker.withdrawExecution).toHaveBeenCalledWith(
        card.id,
        "lease",
        expect.any(String),
      );
      expect(card.state).toBe("ready");
    },
  );
  it("fails closed when the final connection check fails", async () => {
    const { app, card } = harness();
    connection
      .mockResolvedValueOnce(await connection())
      .mockRejectedValueOnce(new Error("host down"));
    await app.approve(card.id);
    expect(query).not.toHaveBeenCalled();
    expect(app.broker.withdrawExecution).toHaveBeenCalledOnce();
  });
  it("brings the endpoint check forward when an approved query errors", async () => {
    const { app, card } = harness();
    app.nextCheckAt = Number.MAX_SAFE_INTEGER;
    query.mockResolvedValueOnce({ results: [], error: "Connection terminated unexpectedly" });
    await app.approve(card.id);
    expect(query).toHaveBeenCalledWith(executed(card.sql));
    expect(app.finish).toHaveBeenCalledWith(card.id, "failed", "query failed", {
      reason: "Connection terminated unexpectedly",
      recorded: true,
    });
    expect(app.nextCheckAt).toBe(0);
  });
  it("detects a schema identity change even when connection names match", async () => {
    const { app } = harness();
    connection.mockResolvedValue({
      id: 1,
      connectionName: "test",
      databaseType: "postgresql",
      databaseName: "test",
      defaultSchema: "private",
      readOnlyMode: false,
    });
    expect(await app.checkConnection()).toBe(false);
    expect(app.autoEnabled).toBe(false);
  });
  it("does not execute a late provider answer after human approval", async () => {
    const { app, card } = harness();
    const gate = deferred<AutoEvaluation>();
    app.broker.evaluate.mockReturnValue(gate.promise);
    mockCatalog(card.sql, { "public.products": { quantity: "int4" } });
    const pending = app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    await app.approve(card.id);
    gate.resolve(evaluation());
    await pending;
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledTimes(3);
  });
  it("keeps metadata errors manual even with visible detection disabled", async () => {
    const { app, card } = harness();
    query.mockResolvedValue({ error: "metadata unavailable", results: [] });
    await app.evaluateNext();
    expect(card.autoStatus).toContain("Metadata query failed");
    expect(app.broker.evaluate).not.toHaveBeenCalled();
  });
  it("holds email locally before catalog access or inference", async () => {
    const { app, card } = harness();
    card.sql = "SELECT email FROM public.users LIMIT 5";
    app.execution = delivered(app, card);
    await app.evaluateNext();
    expect(query).not.toHaveBeenCalled();
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(card.autoStatus).toContain("Sensitive source or alias: email");
  });
  it("preserves the local hold after disabling and posts its original reason", async () => {
    const { app, card } = harness();
    card.sql = "SELECT email IS NOT NULL AS has_contact FROM public.users LIMIT 1";
    await app.evaluateNext();
    const status = card.autoStatus;
    expect(status).toContain("Sensitive source or alias: email");
    await app.toggleAuto({ closest: () => null });
    expect(card.autoStatus).toBe(status);
    await app.reject(card.id);
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({
        autoHold: { sent: false, reason: "Sensitive source or alias: email" },
      }),
    );
    expect(app.broker.evaluate).not.toHaveBeenCalled();
  });
  it("preserves a completed Jev concern when Auto mode is disabled", async () => {
    const { app, card } = harness();
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
    });
    const answer = { ...evaluation(), eligible: false, reasons: ["Potential personal disclosure"] };
    app.broker.evaluate.mockResolvedValue(answer);
    await app.evaluateNext();
    await app.toggleAuto({ closest: () => null });
    expect(card.evaluation).toEqual(answer);
    expect(card.autoStatus).toBe("Needs review: Potential personal disclosure");
    expect(app.autoHold(card)).toBeUndefined();
    expect(app.broker.executing).not.toHaveBeenCalled();
  });
  it("records switching off during evaluation and ignores a late provider approval", async () => {
    const { app, card } = harness();
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
    });
    const response = deferred<AutoEvaluation>();
    app.broker.evaluate.mockReturnValue(response.promise);
    const pending = app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    const signal = app.broker.evaluate.mock.calls[0][5] as AbortSignal;
    await app.toggleAuto({ closest: () => null });
    expect(app.mode).toBe("read");
    expect(signal.aborted).toBe(true);
    expect(card.autoStatus).toBe("Needs review: Auto mode disabled while evaluating");
    response.resolve(evaluation());
    await pending;
    expect(card.autoStatus).toBe("Needs review: Auto mode disabled while evaluating");
    expect(card.evaluation).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
    await app.reject(card.id);
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({
        autoHold: {
          sent: true,
          reason: "Auto mode disabled while evaluating",
          model: AUTO_MODEL,
        },
      }),
    );
  });
  // An armed mode is the human's authority; an automatic approval stays a read whatever it is.
  it.each(["write", "destructive"])(
    "keeps the evaluation when %s is confirmed meanwhile, and runs the read",
    async (next) => {
      const { app, card } = harness();
      vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
        complete: true,
        reasons: [],
        input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
      });
      const response = deferred<AutoEvaluation>();
      app.broker.evaluate.mockReturnValue(response.promise);
      const pending = app.evaluateNext();
      await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
      const signal = app.broker.evaluate.mock.calls[0][5] as AbortSignal;
      const generation = app.autoGeneration;
      app.confirmModal = { open: vi.fn() };
      app.requestMode(next);
      app.confirmModal.open.mock.calls[0][0].onConfirm();
      expect(app.mode).toBe(next);
      expect(app.autoEnabled).toBe(true);
      expect(app.autoGeneration).toBe(generation);
      expect(signal.aborted).toBe(false);
      response.resolve(evaluation());
      await pending;
      await vi.waitFor(() => expect(query).toHaveBeenLastCalledWith(executed(card.sql)));
      expect(app.broker.executing).toHaveBeenCalledOnce();
      expect(app.broker.executing.mock.calls[0][5]).toBe("read");
    },
  );
  it.each([
    ["SELECT email FROM public.contacts LIMIT 5", "Sensitive source or alias: email"],
    ["SELECT company_name FROM public.firms LIMIT 5", "Sensitive source or alias: company_name"],
    [
      "SELECT quantity FROM public.products WHERE note = 'alex@example.invalid'",
      "Sensitive input stays on this machine",
    ],
  ])("keeps %s local when all display detections are disabled", async (sql, reason) => {
    const { app, card } = harness();
    app.settingsStore.get = () => ({
      piiFlagging: false,
      clientFlagging: false,
    });
    card.sql = sql;
    app.execution = delivered(app, card);
    card.schema = { tables: [], pii: [], client: [], complete: true };
    await app.evaluateNext();
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toBe(`Needs review: ${reason}`);
    expect(query).not.toHaveBeenCalled();
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
  });
  it.each([
    [
      "SELECT sku, product_name, price FROM public.products LIMIT 10",
      "products",
      [
        ["sku", "text"],
        ["product_name", "text"],
        ["price", "numeric"],
      ],
    ],
    [
      "SELECT status, total FROM public.orders LIMIT 5",
      "orders",
      [
        ["status", "text"],
        ["total", "numeric"],
      ],
    ],
  ] as const)(
    "sends only referenced metadata for %s and preserves manual approval on concern",
    async (sql, table, columns) => {
      const { app, card } = harness();
      card.sql = sql;
      app.execution = delivered(app, card);
      mockCatalog(sql, {
        [`public.${table}`]: Object.fromEntries([...columns, ["id", "int4"], ["user_id", "int4"]]),
      });
      const concern = evaluation();
      concern.eligible = false;
      concern.reasons = ["Potential access secret disclosure"];
      concern.probabilities.secret_disclosure = 0.5;
      app.broker.evaluate.mockResolvedValue(concern);
      await app.evaluateNext();
      expect(app.broker.evaluate).toHaveBeenCalledOnce();
      expect(app.broker.evaluate.mock.calls[0][4]).toEqual({
        dialect: "postgresql",
        sql: expect.stringContaining(`FROM public.${table}`),
        dependencies: columns.map(([column, type]) => ({
          schema: "public",
          table,
          column,
          type,
          usage: "output",
        })),
      });
      expect(app.broker.executing).not.toHaveBeenCalled();
      expect(card.state).toBe("ready");
      expect(card.evaluation).toEqual(concern);
      await app.approve(card.id);
      expect(app.broker.executing).toHaveBeenCalledOnce();
      expect(query).toHaveBeenCalledTimes(3);
    },
  );
  it("does not retain malformed provider data that would block a later human approval", async () => {
    const { app, card } = harness();
    mockCatalog(card.sql, { "public.products": { quantity: "int4" } });
    app.broker.evaluate.mockResolvedValue({ eligible: true });
    await app.evaluateNext();
    expect(card.evaluation).toBeUndefined();
    expect(card.autoStatus).toContain("Invalid evaluator response");
    await app.approve(card.id);
    expect(app.broker.executing).toHaveBeenCalledOnce();
  });
  it.each(["write", "destructive"])("keeps Auto mode when cancelling the switch to %s", (next) => {
    const { app } = harness();
    const panel = { innerHTML: "", hidden: true, querySelector: () => ({ focus: vi.fn() }) };
    app.confirmModal = new ConfirmModal({
      addEventListener: vi.fn(),
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const controller = new AbortController();
    app.autoAbort = controller;
    const generation = app.autoGeneration;
    app.requestMode(next);
    expect(app.confirmModal.isOpen).toBe(true);
    // What confirming means for Auto mode is one line of its own.
    expect(panel.innerHTML).toContain(
      next === "write"
        ? "Writes always wait for you. Auto mode only approves reads."
        : "Destructive statements always wait for you. Auto mode only approves reads.",
    );
    expect(panel.innerHTML).toContain('<p class="confirm-auto">');
    if (next === "destructive") expect(panel.innerHTML).toContain("data-confirm-go disabled");
    expect(app.confirmModal.cancel()).toBe(true);
    expect(app.autoEnabled).toBe(true);
    expect(app.autoGeneration).toBe(generation);
    expect(app.mode).toBe("read");
    expect(controller.signal.aborted).toBe(false);
    expect(app.reportConnection).not.toHaveBeenCalled();
  });
  it.each(["write", "destructive"])(
    "ends a pending activation with both Auto mode and a switch to %s confirmed meanwhile",
    async (next) => {
      const { app } = harness();
      app.autoEnabled = false;
      app.confirmModal = { open: vi.fn(), cancel: vi.fn() };
      const key = deferred<string>();
      storageRead.mockReturnValue(key.promise);
      const pending = app.toggleAuto({ ...control(), closest: () => null });
      app.requestMode(next);
      app.confirmModal.open.mock.calls[0][0].onConfirm();
      key.resolve("saved-key");
      await pending;
      expect(app.autoEnabled).toBe(true);
      expect(app.mode).toBe(next);
      expect(app.autoKey).toBe("saved-key");
      expect(app.broker.checkEvaluator).toHaveBeenCalledOnce();
      expect(app.confirmModal.cancel).not.toHaveBeenCalled();
    },
  );
  it.each(["write", "destructive"])(
    "keeps %s armed when Auto mode turns on, then off",
    async (mode) => {
      const { app } = harness();
      app.autoEnabled = false;
      app.mode = mode;
      app.confirmModal = { cancel: vi.fn() };
      storageRead.mockResolvedValue("saved-key");
      await app.toggleAuto({ ...control(), closest: () => null });
      expect(app.autoEnabled).toBe(true);
      expect(app.mode).toBe(mode);
      await app.toggleAuto({ closest: () => null });
      expect(app.autoEnabled).toBe(false);
      expect(app.mode).toBe(mode);
    },
  );
  it("keeps Auto mode on when the armed mode drops back to Read-only", () => {
    const { app } = harness();
    app.mode = "destructive";
    const generation = app.autoGeneration;
    app.requestMode("write");
    app.applyMode("read");
    expect(app.mode).toBe("read");
    expect(app.autoEnabled).toBe(true);
    expect(app.autoGeneration).toBe(generation);
  });
});

describe("Auto mode beside an armed mode", () => {
  it.each(["write", "destructive"])(
    "still runs an eligible read automatically with %s armed, declared as a read",
    async (mode) => {
      const { app, card } = harness();
      app.mode = mode;
      mockCatalog(card.sql, { "public.products": { quantity: "int4" } });
      app.broker.evaluate.mockResolvedValue(evaluation());
      await app.evaluateNext();
      await vi.waitFor(() => expect(query).toHaveBeenLastCalledWith(executed(card.sql)));
      expect(app.broker.executing).toHaveBeenCalledOnce();
      expect(app.broker.executing.mock.calls[0][2]).toMatchObject({ source: "automatic" });
      expect(app.broker.executing.mock.calls[0][5]).toBe("read");
    },
  );
  // A regression upstream (selection, analysis) must still meet the gate: whatever is armed,
  // an automatic approval of anything but a plain read goes back to a person, unrun and undecided.
  it.each([
    ["read", "UPDATE public.products SET quantity = 0"],
    ["write", "UPDATE public.products SET quantity = 0"],
    ["destructive", "UPDATE public.products SET quantity = 0"],
    ["write", "DELETE FROM public.products"],
    ["destructive", "DELETE FROM public.products"],
    ["destructive", "DROP TABLE public.products"],
    ["destructive", "SELECT 1; DELETE FROM public.products"],
  ])("with %s armed, never approves %s automatically", async (mode, sql) => {
    const { app, card } = harness();
    app.mode = mode;
    // No run confirm to stand in for the gate: only the ceiling keeps this from running.
    app.settingsStore.get = () => ({ confirmWrites: false });
    app.confirmModal = { open: vi.fn(), dismissFor: vi.fn() };
    card.sql = sql;
    app.execution = delivered(app, card);
    await app.approve(card.id, false, evaluation());
    expect(app.confirmModal.open).not.toHaveBeenCalled();
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toBe("Needs review: A parsed single read is required");
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(app.broker.result).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
  // A person's write may change the catalog the evaluation read: Auto mode holds, then starts over.
  it("evaluates a read again once a person's write that ran meanwhile ends", async () => {
    const { app, card } = harness();
    app.mode = "write";
    app.settingsStore.get = () => ({ confirmWrites: false });
    const write: Card = {
      ...card,
      id: "write",
      leaseId: "write-lease",
      sql: "UPDATE public.products SET quantity = 0",
    };
    app.cards.push(write);
    app.execution.remember(write);
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
    });
    const first = deferred<AutoEvaluation>();
    app.broker.evaluate.mockReturnValueOnce(first.promise).mockResolvedValue(evaluation());
    const evaluating = app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    const signal = app.broker.evaluate.mock.calls[0][5] as AbortSignal;
    const ran = deferred<{ results: { rows: never[]; fields: never[] }[] }>();
    query.mockImplementationOnce(() => ran.promise);
    const human = app.approve(write.id);
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(write.sql)));
    expect(signal.aborted).toBe(true);
    first.resolve(evaluation());
    await evaluating;
    // Held while the write runs: the read neither ran nor was evaluated again, and says nothing
    // a person would start reading, since Auto mode takes it again.
    expect(card.autoStatus).toBeUndefined();
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(app.broker.evaluate).toHaveBeenCalledOnce();
    expect(app.autoEnabled).toBe(true);
    ran.resolve({ results: [{ rows: [], fields: [] }] });
    await human;
    await vi.waitFor(() => expect(query).toHaveBeenLastCalledWith(executed(card.sql)));
    expect(app.broker.evaluate).toHaveBeenCalledTimes(2);
    expect(app.broker.executing).toHaveBeenCalledTimes(2);
    expect(app.broker.executing.mock.calls[1][5]).toBe("read");
    expect(app.renderQueue).not.toHaveBeenCalledWith();
  });
  // A person's UPDATE beside the harness read, with Write armed and no run confirm in the way.
  function personWrite(app: ReturnType<typeof harness>["app"], card: Card): Card {
    app.mode = "write";
    app.settingsStore.get = () => ({ confirmWrites: false });
    const write: Card = {
      ...card,
      id: "write",
      leaseId: "write-lease",
      sql: "UPDATE public.products SET quantity = 0",
    };
    app.cards.push(write);
    app.execution.remember(write);
    return write;
  }
  const readInput = (sql: string) => ({
    complete: true,
    reasons: [],
    input: { dialect: "postgresql" as const, sql, dependencies: [] },
  });
  // A host call the abort cannot reach may settle after the retry started: it must not relabel it.
  it("lets a cut-off evaluation that settles late leave its retry alone", async () => {
    const { app, card } = harness();
    const write = personWrite(app, card);
    const late = deferred<ReturnType<typeof readInput>>();
    vi.spyOn(app.annotator, "inspectRead")
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(readInput(card.sql));
    const retry = deferred<AutoEvaluation>();
    app.broker.evaluate.mockReturnValueOnce(retry.promise);
    const cut = app.evaluateNext();
    await vi.waitFor(() => expect(app.annotator.inspectRead).toHaveBeenCalledOnce());
    await app.approve(write.id);
    expect(query).toHaveBeenCalledWith(executed(write.sql));
    // The write ended and the evaluator was freed at once: the retry runs while the cut call hangs.
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    expect(card.autoStatus).toBe(AUTO_EVALUATING);
    late.resolve(readInput(card.sql));
    await cut;
    expect(card.autoStatus).toBe(AUTO_EVALUATING);
    retry.resolve(evaluation());
    await vi.waitFor(() => expect(query).toHaveBeenLastCalledWith(executed(card.sql)));
    expect(app.broker.executing).toHaveBeenCalledTimes(2);
  });
  // Decided by hand during the write, a read whose SQL already left still says it was sent.
  it("records that a read cut off by a person's write was sent, when rejected by hand", async () => {
    const { app, card } = harness();
    const write = personWrite(app, card);
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue(readInput(card.sql));
    app.broker.evaluate.mockReturnValueOnce(deferred<AutoEvaluation>().promise);
    void app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
    const ran = deferred<{ results: { rows: never[]; fields: never[] }[] }>();
    query.mockImplementationOnce(() => ran.promise);
    const human = app.approve(write.id);
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(write.sql)));
    expect(card.autoStatus).toBeUndefined();
    await app.reject(card.id);
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({
        autoHold: {
          sent: true,
          reason: "Evaluation cancelled or authority changed",
          model: AUTO_MODEL,
        },
      }),
    );
    ran.resolve({ results: [{ rows: [], fields: [] }] });
    await human;
  });
  // The next read's evaluation owns the abort: only the hold check stops a reservation in flight.
  it("withdraws an automatic approval awaiting its reservation when a person's write starts", async () => {
    const { app, card } = harness();
    const write = personWrite(app, card);
    const next: Card = {
      ...card,
      id: "next",
      leaseId: "next-lease",
      sql: "SELECT quantity FROM public.products LIMIT 5",
    };
    app.cards.splice(1, 0, next);
    app.execution.remember(next);
    vi.spyOn(app.annotator, "inspectRead").mockImplementation(async (sql: string) =>
      readInput(sql),
    );
    const reservation = deferred<Reserved>();
    app.broker.executing.mockReturnValueOnce(reservation.promise);
    const nextEvaluation = deferred<AutoEvaluation>();
    app.broker.evaluate
      .mockResolvedValueOnce(evaluation())
      .mockReturnValueOnce(nextEvaluation.promise)
      .mockResolvedValue(evaluation());
    void app.evaluateNext();
    await vi.waitFor(() => expect(app.broker.executing).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledTimes(2));
    expect(app.broker.evaluate.mock.calls[1][0]).toBe(next.id);
    await app.approve(write.id);
    expect(query).toHaveBeenCalledWith(executed(write.sql));
    reservation.resolve(reserved());
    await vi.waitFor(() => expect(app.broker.withdrawExecution).toHaveBeenCalledOnce());
    expect(query).not.toHaveBeenCalledWith(executed(card.sql));
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toBe(
      "Needs review: Execution stopped before SQL ran. Approval authority changed",
    );
  });
  // The hold leaves with the cards on a connection switch, whatever became of the old statement.
  it("lets Auto mode evaluate on a new connection while a write on the old one never settles", async () => {
    const { app, card } = harness();
    const write = personWrite(app, card);
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue(readInput(card.sql));
    query.mockImplementationOnce(() => new Promise(() => {}));
    void app.approve(write.id);
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(write.sql)));
    app.onConnectionSwitch();
    const fresh: Card = { ...card, id: "fresh", leaseId: "fresh-lease", autoAttempt: undefined };
    app.cards = [fresh];
    app.execution.remember(fresh);
    // As a new activation leaves it.
    Object.assign(app, {
      autoEnabled: true,
      autoGeneration: app.autoGeneration + 1,
      autoKey: "synthetic-key",
      autoRule: activeEvaluator(DEFAULT_SETTINGS),
    });
    app.broker.evaluate.mockResolvedValue(evaluation());
    await app.evaluateNext();
    expect(app.broker.evaluate).toHaveBeenCalledOnce();
    expect(app.broker.evaluate.mock.calls[0][0]).toBe(fresh.id);
  });
  // Only the evaluation a write cut off starts over: a refusal already handed back stays a person's.
  it("leaves a read the evaluator refused with the person across a person's write", async () => {
    const { app, card } = harness();
    app.mode = "write";
    app.settingsStore.get = () => ({ confirmWrites: false });
    const write: Card = {
      ...card,
      id: "write",
      leaseId: "write-lease",
      sql: "UPDATE public.products SET quantity = 0",
    };
    app.cards.push(write);
    app.execution.remember(write);
    vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
    });
    const concern = {
      ...evaluation(),
      eligible: false,
      reasons: ["Potential personal disclosure"],
    };
    app.broker.evaluate.mockResolvedValueOnce(concern).mockResolvedValue(evaluation());
    await app.evaluateNext();
    expect(card.autoStatus).toBe("Needs review: Potential personal disclosure");
    await app.approve(write.id);
    expect(query).toHaveBeenCalledWith(executed(write.sql));
    await app.evaluateNext();
    expect(app.broker.evaluate).toHaveBeenCalledOnce();
    expect(card.evaluation).toEqual(concern);
    expect(card.autoStatus).toBe("Needs review: Potential personal disclosure");
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalledWith(executed(card.sql));
  });
  it.each(["write", "destructive"])(
    "shows the AUTO MODE chip, then the %s chip to its right",
    (mode) => {
      const { app } = harness();
      const armed = { innerHTML: "" };
      app.root = { querySelector: (s: string) => (s === "#armed" ? armed : null) };
      app.mode = mode;
      app.renderArmed();
      const label = mode === "write" ? "WRITE MODE" : "DESTRUCTIVE MODE";
      expect(armed.innerHTML).toContain("AUTO MODE");
      expect(armed.innerHTML).toContain(label);
      expect(armed.innerHTML.indexOf("AUTO MODE")).toBeLessThan(armed.innerHTML.indexOf(label));
      expect(armed.innerHTML).toContain("data-auto-toggle");
      expect(armed.innerHTML).toContain("data-disarm");
      app.autoEnabled = false;
      app.renderArmed();
      expect(armed.innerHTML).not.toContain("AUTO MODE");
      expect(armed.innerHTML).toContain(label);
    },
  );
});

describe("Auto mode queue while an approved read executes", () => {
  const empty = { results: [{ rows: [], fields: [] }] };

  // Two reads, both cleared by Jev; the host metadata step is stubbed out.
  function twoReads() {
    const { app, card } = harness();
    const next: Card = {
      ...card,
      id: "next",
      leaseId: "next-lease",
      sql: "SELECT price FROM public.products LIMIT 5",
    };
    app.cards.push(next);
    app.execution.remember(next);
    vi.spyOn(app.annotator, "inspectRead").mockImplementation(async (sql: string) => ({
      complete: true,
      reasons: [],
      input: { dialect: "postgresql", sql, dependencies: [] },
    }));
    app.broker.evaluate.mockImplementation(async () => evaluation());
    return { app, card, next };
  }

  it("evaluates and runs the next read while the first one is still executing", async () => {
    const { app, card, next } = twoReads();
    const first = deferred<typeof empty>();
    query.mockImplementation((sql: string) =>
      untag(sql) === card.sql ? first.promise : Promise.resolve(empty),
    );
    const pending = app.evaluateNext();
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(next.sql)));
    expect(card.state).toBe("executing");
    expect(card.autoStatus).toBe(AUTO_APPROVED);
    const html = cardHtml(card, "postgresql", new Map());
    expect(html).not.toContain("Auto mode is evaluating");
    expect(html).toContain("This read was approved automatically");
    first.resolve(empty);
    await pending;
    expect(app.broker.executing.mock.calls.map((c: unknown[]) => c[0])).toEqual([card.id, next.id]);
    for (const call of app.broker.executing.mock.calls) {
      expect(call[2]).toMatchObject({ source: "automatic" });
    }
    // The second read delivered its result while the first was still running.
    expect(app.broker.result.mock.calls.map((c: unknown[]) => c[0])).toEqual([next.id, card.id]);
  });

  it("evaluates no new read while three automatic reads are still running", async () => {
    const { app, card } = twoReads();
    const reads: Card[] = [1, 2, 3].map((n) => ({
      ...card,
      id: `read-${n}`,
      leaseId: `lease-${n}`,
      sql: `SELECT price FROM public.products LIMIT ${n}`,
    }));
    app.cards = [card, ...reads];
    for (const read of reads) app.execution.remember(read);
    const held = new Map<string, ReturnType<typeof deferred<typeof empty>>>();
    query.mockImplementation((sent: string) => {
      const sql = untag(sent);
      if (sql === reads[2].sql) return Promise.resolve(empty);
      const gate = deferred<typeof empty>();
      held.set(sql, gate);
      return gate.promise;
    });
    const pending = app.evaluateNext();
    await vi.waitFor(() => expect(held.size).toBe(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(app.broker.evaluate).toHaveBeenCalledTimes(3);
    expect(reads[2].state).toBe("ready");
    held.get(card.sql)?.resolve(empty);
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(reads[2].sql)));
    for (const gate of held.values()) gate.resolve(empty);
    await pending;
  });

  it("keeps the first approval when the next read's evaluation is aborted before its SQL", async () => {
    const { app, card, next } = twoReads();
    const executing = deferred<Reserved>();
    const nextAnswer = deferred<AutoEvaluation>();
    app.broker.executing.mockImplementation(async (id: string) =>
      id === card.id ? executing.promise : reserved(),
    );
    app.broker.evaluate.mockImplementation(async (id: string) =>
      id === next.id ? nextAnswer.promise : evaluation(),
    );
    const pending = app.evaluateNext();
    // The first read must be held before its SQL, the window where its approval is checked.
    await vi.waitFor(() => {
      expect(app.broker.executing.mock.calls.some((c: unknown[]) => c[0] === card.id)).toBe(true);
      expect(app.broker.evaluate).toHaveBeenCalledTimes(2);
    });
    // A human approves the next card mid-evaluation, which aborts that evaluation only.
    await app.approve(next.id);
    executing.resolve(reserved());
    nextAnswer.resolve(evaluation());
    await pending;
    expect(
      query.mock.calls.filter((c: unknown[]) => untag(String(c[0])) === card.sql),
    ).toHaveLength(1);
    expect(app.broker.withdrawExecution).not.toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.any(String),
    );
  });

  it("still withdraws the first read if Auto mode is disabled before its SQL", async () => {
    const { app, card, next } = twoReads();
    const executing = deferred<Reserved>();
    const nextAnswer = deferred<AutoEvaluation>();
    app.broker.executing.mockImplementation(async (id: string) =>
      id === card.id ? executing.promise : reserved(),
    );
    app.broker.evaluate.mockImplementation(async (id: string) =>
      id === next.id ? nextAnswer.promise : evaluation(),
    );
    const pending = app.evaluateNext();
    // The first read must be held before its SQL, the window where its approval is checked.
    await vi.waitFor(() => {
      expect(app.broker.executing.mock.calls.some((c: unknown[]) => c[0] === card.id)).toBe(true);
      expect(app.broker.evaluate).toHaveBeenCalledTimes(2);
    });
    app.resetAuto("Auto mode disabled");
    executing.resolve(reserved());
    nextAnswer.resolve(evaluation());
    await pending;
    expect(query).not.toHaveBeenCalledWith(executed(card.sql));
    expect(app.broker.withdrawExecution).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.any(String),
    );
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toMatch(/^Needs review: /);
  });

  describe("15 s evaluation budget", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal("window", { setTimeout, clearTimeout });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops at Jev's answer instead of running over the execution preamble", async () => {
      const { app, card } = harness();
      vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
        complete: true,
        reasons: [],
        input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
      });
      app.broker.evaluate.mockResolvedValue(evaluation());
      const executing = deferred<Reserved>();
      app.broker.executing.mockReturnValue(executing.promise);
      const pending = app.evaluateNext();
      await vi.waitFor(() => expect(app.broker.executing).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(16_000);
      executing.resolve(reserved());
      await pending;
      expect(query).toHaveBeenCalledWith(executed(card.sql));
      expect(app.broker.withdrawExecution).not.toHaveBeenCalled();
    });

    it("still sends a slow evaluation to manual review", async () => {
      const { app, card } = harness();
      vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
        complete: true,
        reasons: [],
        input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
      });
      const answer = deferred<AutoEvaluation>();
      app.broker.evaluate.mockReturnValue(answer.promise);
      const pending = app.evaluateNext();
      await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(15_000);
      expect(card.autoStatus).toBe("Needs review: Evaluation timed out. Approve manually");
      answer.resolve(evaluation());
      await pending;
      expect(app.broker.executing).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    });

    it("keeps the timeout when the evaluator's error arrives after the deadline", async () => {
      const { app, card } = harness();
      vi.spyOn(app.annotator, "inspectRead").mockResolvedValue({
        complete: true,
        reasons: [],
        input: { dialect: "postgresql", sql: card.sql, dependencies: [] },
      });
      const answer = deferred<AutoEvaluation>();
      app.broker.evaluate.mockReturnValue(answer.promise);
      const pending = app.evaluateNext();
      await vi.waitFor(() => expect(app.broker.evaluate).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(15_000);
      answer.reject(new EvaluatorFailure({ stage: "http", status: 503 }));
      await pending;
      expect(card.autoStatus).toBe("Needs review: Evaluation timed out. Approve manually");
      expect(card.autoFailure).toEqual({ stage: "timeout" });
      await app.reject(card.id);
      expect(app.broker.result).toHaveBeenCalledWith(
        card.id,
        card.leaseId,
        expect.objectContaining({
          autoHold: expect.objectContaining({ failure: { stage: "timeout" } }),
        }),
      );
    });

    // Held by the evaluator, the queued read would never be evaluated nor left to a human, so its
    // alert would stay owed to Auto mode for good.
    it("frees the evaluator at the deadline when a host call never answers", async () => {
      const { app, card } = harness();
      const queued: Card = { ...card, id: "req_b", leaseId: "lease_b" };
      app.cards.push(queued);
      const stuck = deferred<null>();
      const inspect = vi
        .spyOn(app.annotator, "inspectRead")
        .mockReturnValueOnce(stuck.promise)
        .mockReturnValueOnce(new Promise(() => {}));
      const first = app.evaluateNext();
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(15_000);
      expect(card.autoStatus).toBe("Needs review: Evaluation timed out. Approve manually");
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
      expect(queued.autoStatus).toBe(AUTO_EVALUATING);
      // The first evaluation settling late leaves the one now running alone.
      stuck.resolve(null);
      await first;
      expect(app.autoBusy).toBe(true);
      expect(app.autoCard).toBe(queued);
    });
  });
});

describe("stopping a running query", () => {
  type Answer = { results: { rows: Record<string, unknown>[]; fields: [] }[]; error?: unknown };
  const answer = (row: Record<string, unknown>): Answer => ({
    results: [{ rows: [row], fields: [] }],
  });
  const sent = answer({ sent: true, matches: "1" });
  const notFound = answer({ sent: null, matches: "0" });
  const cancelled: Answer = {
    results: [],
    error: { message: "canceling statement due to user request" },
  };

  // The approved query is held on `run`; every stop statement goes through `stop`.
  function running(onStop: (sql: string) => Promise<Answer>, minutes = 0) {
    const { app, card } = harness();
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoStopMinutes: minutes }),
    };
    const run = deferred<Answer>();
    const stop = vi.fn(onStop);
    query.mockImplementation((sql: string) => (TAG.test(sql) ? run.promise : stop(sql)));
    const pending = app.approve(card.id);
    return { app, card, run, stop, pending };
  }

  it("cancels through the database and reports the request as a fact", async () => {
    const { app, card, run, stop, pending } = running(async () => sent);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    expect(stop).toHaveBeenCalledOnce();
    const tag = query.mock.calls
      .map(([sql]) => TAG.exec(sql)?.[0])
      .find(Boolean)
      ?.trimEnd();
    expect(stop.mock.calls[0][0]).toContain(`= '${tag}'`);
    run.resolve(cancelled);
    await pending;
    const message = app.broker.result.mock.calls[0][2].error;
    expect(message).toMatch(
      /^Stop requested by the operator after \d+s\. The query then ended with: canceling statement due to user request$/,
    );
    expect(app.finish).toHaveBeenCalledWith(card.id, "failed", "query failed", {
      reason: message,
      recorded: true,
    });
  });

  it("delivers the normal result when the query finishes before the stop lands", async () => {
    const { app, card, run, pending } = running(async () => notFound);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    run.resolve(answer({ quantity: 3 }));
    await pending;
    const body = app.broker.result.mock.calls[0][2];
    expect(body.status).toBe("approved");
    expect(body.error).toBeUndefined();
    expect(body.rows).toEqual([{ quantity: 3 }]);
  });

  it("never sends a stop once the query has settled", async () => {
    const { app, card, run, stop, pending } = running(async () => notFound);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    run.resolve(answer({ quantity: 3 }));
    await pending;
    app.tickRuns(Date.now());
    app.requestStop(card, "operator");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("keeps one stop request in flight, however often it is asked", async () => {
    const { app, card, stop } = running(() => new Promise<Answer>(() => {}));
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    app.requestStop(card, "operator");
    app.tickRuns(Date.now());
    app.tickRuns(Date.now() + 1000);
    expect(stop).toHaveBeenCalledOnce();
    expect(card.run.stop.state).toBe("pending");
  });

  it("ignores a stop answer that arrives after a connection switch", async () => {
    const late = deferred<Answer>();
    const { app, card, run, pending } = running(() => late.promise);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    app.onConnectionSwitch();
    late.resolve(sent);
    run.resolve(cancelled);
    await pending;
    expect(card.run.stop.state).toBe("pending");
    expect(card.run.stop.sentAt).toBeUndefined();
  });

  it("shows the database's refusal and lets the operator try again", async () => {
    const refusals: Answer[] = [
      { results: [], error: { message: "permission denied to cancel query" } },
      sent,
    ];
    const { app, card, stop } = running(async () => refusals.shift() ?? sent);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.error).toBe("permission denied to cancel query"));
    expect(card.run.stop.state).toBe("idle");
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    expect(card.run.stop.error).toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("gives up after a few attempts that do not find the query", async () => {
    const { app, card, stop } = running(async () => notFound);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    for (let i = 1; i < 5; i++) {
      await vi.waitFor(() => expect(card.run.stop.inFlight).toBe(false));
      app.tickRuns(Date.now());
    }
    await vi.waitFor(() =>
      expect(card.run.stop.error).toBe(
        "The running query was not found in the database's activity",
      ),
    );
    expect(stop).toHaveBeenCalledTimes(5);
  });

  it("auto-stops at the limit captured when the query started", async () => {
    const { app, card, run, stop, pending } = running(async () => sent, 1);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoStopMinutes: 0 }),
    };
    app.tickRuns(card.run.startedAt + 59_000);
    expect(stop).not.toHaveBeenCalled();
    app.tickRuns(card.run.startedAt + 60_000);
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    expect(card.run.stop.by).toBe("limit");
    run.resolve(cancelled);
    await pending;
    expect(app.broker.result.mock.calls[0][2].error).toBe(
      "Stop requested by auto-stop at the 1 min limit set on this connection. The query then ended with: canceling statement due to user request",
    );
  });

  it("keeps the operator's request when the limit is reached afterwards", async () => {
    const { app, card } = running(async () => sent, 1);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    app.tickRuns(card.run.startedAt + 60_000);
    expect(card.run.stop.by).toBe("operator");
  });

  it.each([
    ["sqlite", false, "PostgreSQL or MySQL is required to stop a query."],
    ["mysql", true, "A writable connection is required to stop a MySQL query."],
  ])("runs the untouched SQL and offers no stop on %s (read-only %s)", async (type, ro, why) => {
    const { app, card } = harness();
    connection.mockResolvedValue({
      id: 1,
      connectionName: "test",
      databaseType: type,
      databaseName: "test",
      defaultSchema: "public",
      readOnlyMode: ro,
    });
    Object.assign(app.conn, { databaseType: type, readOnly: ro });
    app.serverVersion = "8.4.0";
    const run = deferred<Answer>();
    query.mockReturnValue(run.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    expect(query).toHaveBeenCalledWith(card.sql);
    expect(card.run.unavailable).toBe(why);
    app.requestStop(card, "operator");
    run.resolve(answer({ quantity: 3 }));
    await pending;
    expect(query).toHaveBeenCalledOnce();
  });

  it("sends MySQL 8.0.19+ a single KILL QUERY batch", async () => {
    const { app, card } = harness();
    connection.mockResolvedValue({
      id: 1,
      connectionName: "test",
      databaseType: "mysql",
      databaseName: "test",
      defaultSchema: "public",
      readOnlyMode: false,
    });
    Object.assign(app.conn, { databaseType: "mysql" });
    app.serverVersion = "8.0.36";
    const run = deferred<Answer>();
    const stop = vi.fn(async () => ({
      results: [
        { rows: [], fields: [] },
        { rows: [{ matches: 1 }], fields: [] },
      ],
    }));
    query.mockImplementation((sql: string) => (TAG.test(sql) ? run.promise : stop(sql)));
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    expect(stop.mock.calls[0][0]).toContain("CONCAT('KILL QUERY ', @gk_target)");
    run.resolve(cancelled);
    await pending;
  });

  it("records the request without claiming it caused an unrelated failure", async () => {
    const { app, card, run, pending } = running(async () => ({
      results: [],
      error: { message: "permission denied to cancel query" },
    }));
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("idle"));
    run.resolve({ results: [], error: { message: 'duplicate key value violates "users_pkey"' } });
    await pending;
    expect(app.broker.result.mock.calls[0][2].error).toMatch(
      /^Stop requested by the operator after \d+s\. The query then ended with: duplicate key value violates "users_pkey"$/,
    );
  });

  it("lets the operator try again when an accepted cancel did not end the query", async () => {
    const { app, card, stop } = running(async () => sent);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(card.run.stop.state).toBe("sent"));
    app.tickRuns(card.run.stop.sentAt + 9_999);
    expect(card.run.stop.state).toBe("sent");
    app.tickRuns(card.run.stop.sentAt + 10_000);
    expect(card.run.stop.state).toBe("idle");
    expect(app.renderQueue).toHaveBeenLastCalledWith(card.id);
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  });

  it("still stops a query whose lease was lost while it runs", async () => {
    const { app, card, stop } = running(async () => sent);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    card.authorityLost = true;
    app.requestStop(card, "operator");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });

  it("forgets the server version with the endpoint check on a switch or a reactivation", () => {
    const { app } = harness();
    app.resetCheck();
    expect(app.serverVersion).toBeNull();
  });

  it("offers no Stop until a check has reported the server version", async () => {
    const { app, card } = harness();
    connection.mockResolvedValue({
      id: 1,
      connectionName: "test",
      databaseType: "mysql",
      databaseName: "test",
      defaultSchema: "public",
      readOnlyMode: false,
    });
    Object.assign(app.conn, { databaseType: "mysql" });
    app.serverVersion = null;
    const run = deferred<Answer>();
    query.mockReturnValue(run.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    expect(card.run.unavailable).toBe("MySQL 8.0.19 or later is required to stop a query.");
    expect(query).toHaveBeenCalledWith(card.sql);
    run.resolve(answer({ quantity: 3 }));
    await pending;
  });
});

describe("sensitivity recorded with the decision", () => {
  it("keeps raw flags on the card even when the display toggles hide them", async () => {
    const { app, card } = harness();
    app.renderCardSchema = vi.fn();
    card.sql = "SELECT email FROM public.users";
    await app.analyzeSchema(card);
    expect(card.schema?.pii).toEqual([]);
    expect(card.sensitivity).toEqual({ pii: true, value: false, client: false });
  });

  it("falls back to the SQL text when the decision lands before the analysis", async () => {
    const { app, card } = harness();
    card.sql = "SELECT email FROM public.users";
    app.execution = delivered(app, card);
    await app.postExecuting(card);
    expect(app.broker.executing.mock.calls[0][3]).toEqual({
      pii: true,
      value: false,
      client: false,
    });
  });

  it("records the PII an untraced output was found to return, with the decision", async () => {
    const { app, card } = harness();
    app.renderCardSchema = vi.fn();
    card.sql = "SELECT u.email, f.* FROM public.users u, contact_points(u.id) f";
    app.execution = delivered(app, card);
    await app.analyzeSchema(card);
    expect(card.schema?.complete).toBe(false);
    const found = { pii: true, value: false, client: false };
    expect(card.sensitivity).toEqual(found);
    await app.postExecuting(card);
    await app.postResult(card, { status: "rejected" });
    expect(app.broker.executing.mock.calls[0][3]).toEqual(found);
    expect(app.broker.result.mock.calls[0][2].sensitivity).toEqual(found);
  });

  it("records nothing for an untraced output with nothing found, never an all-clear", async () => {
    const { app, card } = harness();
    app.renderCardSchema = vi.fn();
    card.sql = "SELECT f.* FROM contact_points(1) f";
    app.execution = delivered(app, card);
    await app.analyzeSchema(card);
    expect(card.schema?.complete).toBe(false);
    expect(card.sensitivity).toBeUndefined();
    await app.postExecuting(card);
    expect(app.broker.executing.mock.calls[0][3]).toBeUndefined();
  });

  it("posts the card's analysis with an approval and with a rejection", async () => {
    const { app, card } = harness();
    const recorded = { pii: false, value: true, client: true };
    card.sensitivity = recorded;
    await app.postExecuting(card);
    await app.postResult(card, { status: "rejected" });
    expect(app.broker.executing.mock.calls[0][3]).toEqual(recorded);
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ sensitivity: recorded });
  });
});

describe("generation changes during an approved run", () => {
  const rows = { results: [{ rows: [{ quantity: 3 }], fields: [{ name: "quantity" }] }] };

  it("delivers the result when only the schema changed while the query ran", async () => {
    const { app, card } = harness();
    const run = deferred<typeof rows>();
    query.mockReturnValue(run.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    // What the tablesChanged handler does to the generation; it keeps the cards.
    app.connGeneration++;
    run.resolve(rows);
    await pending;
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({
      status: "approved",
      rows: [{ quantity: 3 }],
    });
    expect(app.finish).toHaveBeenCalledWith(
      card.id,
      "approved",
      expect.any(String),
      expect.anything(),
    );
  });

  it("still withholds the rows after a connection switch", async () => {
    const { app, card } = harness();
    const run = deferred<typeof rows>();
    query.mockReturnValue(run.promise);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(card.state).toBe("executing"));
    app.onConnectionSwitch();
    run.resolve(rows);
    await pending;
    expect(app.broker.result).not.toHaveBeenCalled();
  });

  it("withholds the rows when the connection switches while they are sealed", async () => {
    const { app, card } = harness();
    const sealing = deferred<string>();
    app.archive.seal = vi.fn(() => sealing.promise);
    query.mockResolvedValue(rows);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(app.archive.seal).toHaveBeenCalled());
    app.onConnectionSwitch();
    sealing.resolve("c2VhbGVk");
    await pending;
    expect(app.broker.result).not.toHaveBeenCalled();
  });
});

describe("kept results", () => {
  const rows = { results: [{ rows: [{ quantity: 3 }], fields: [{ name: "quantity" }] }] };

  it("seals what the agent is sent and posts it with the decision", async () => {
    const { app, card } = harness();
    query.mockResolvedValue(rows);
    await app.approve(card.id);
    const [sealedResult, requestId] = app.archive.seal.mock.calls[0];
    expect(requestId).toBe(card.id);
    const body = app.broker.result.mock.calls[0][2];
    expect(sealedResult).toEqual({
      fields: body.fields,
      rows: body.rows,
      rowCount: body.rowCount,
      truncated: body.truncated,
    });
    expect(body.archive).toBe("c2VhbGVk");
    expect(app.finish).toHaveBeenCalledWith(card.id, "approved", expect.any(String), {
      result: sealedResult,
      recorded: true,
      kept: true,
    });
  });

  it("keeps renewing the execution lease while the result is sealed", async () => {
    const { app, card } = harness();
    const sealing = deferred<string>();
    app.archive.seal = vi.fn(() => sealing.promise);
    app.broker.renew = vi.fn(async () => ({ ok: true, leaseExpiresAt: Date.now() + 30_000 }));
    query.mockResolvedValue(rows);
    const pending = app.approve(card.id);
    await vi.waitFor(() => expect(app.archive.seal).toHaveBeenCalled());
    expect(card.state).toBe("executing");
    await app.renew();
    expect(app.broker.renew).toHaveBeenCalledWith(card.id, card.leaseId);
    sealing.resolve("c2VhbGVk");
    await pending;
    expect(app.broker.result.mock.calls[0][2].archive).toBe("c2VhbGVk");
  });

  it.each([
    ["acknowledged", true],
    ["refused", false],
  ])("lists a decline as recorded only when the server %s it", async (_, ok) => {
    const { app, card } = harness();
    app.setCardState = vi.fn();
    app.broker.result = vi.fn(async () => ok);
    await app.reject(card.id, "use the replica");
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ declinedBy: "human" });
    expect(app.finish).toHaveBeenCalledWith(card.id, "rejected", "declined", {
      reason: "use the replica",
      declinedBy: "human",
      recorded: ok,
      sent: ok ? "use the replica" : undefined,
    });
  });

  it("still delivers the rows to the agent when they cannot be sealed", async () => {
    const { app, card } = harness();
    app.archive.seal = vi.fn(async () => {
      throw new Error("Result key was not stored");
    });
    query.mockResolvedValue(rows);
    await app.approve(card.id);
    const body = app.broker.result.mock.calls[0][2];
    expect(body).toMatchObject({ status: "approved", rows: [{ quantity: 3 }] });
    expect(body).not.toHaveProperty("archive");
  });

  // Beekeeper 6.1.6's plugin frame: getRandomValues only, no crypto.subtle.
  it("delivers the rows once, unsealed and without an error, where Beekeeper has no Web Crypto", async () => {
    const { app, card } = harness();
    vi.mocked(log.error).mockClear();
    const native = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: native.getRandomValues.bind(native) });
    try {
      query.mockResolvedValue(rows);
      await app.approve(card.id);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(app.archive.seal).not.toHaveBeenCalled();
    expect(app.broker.result).toHaveBeenCalledOnce();
    const body = app.broker.result.mock.calls[0][2];
    expect(body).toMatchObject({ status: "approved", rows: [{ quantity: 3 }] });
    expect(body).not.toHaveProperty("archive");
    expect(app.finish).toHaveBeenCalledWith(
      card.id,
      "approved",
      expect.any(String),
      expect.objectContaining({ kept: false }),
    );
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe("load check", () => {
  const HEAVY: LoadResult = {
    lines: [["Reads every row of ", { code: "big" }, " without a ", { code: "WHERE" }, " clause"]],
    notes: [],
    estimates: [{ table: "big", rows: 2_000_000 }],
    heavy: true,
    complete: true,
  };
  const UNKNOWN: LoadResult = {
    lines: [],
    notes: [[{ code: "daily" }, " is a view with no row estimate"]],
    estimates: [],
    heavy: false,
    complete: false,
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function arrive(
    app: ReturnType<typeof harness>["app"],
    card: Card,
    result: Promise<LoadResult | undefined>,
    autoDenyHeavy = true,
    loaded = true,
  ) {
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy }),
      loadedForConnection: () => loaded,
    };
    vi.spyOn(app.annotator, "inspectLoad").mockReturnValue(result);
    app.startLoad(card, true);
  }

  it("evaluates a heavy read and runs it once Jev clears it, with auto-deny off", async () => {
    const { app, card } = harness();
    card.load = Promise.resolve(HEAVY);
    card.loadResult = HEAVY;
    mockCatalog(card.sql, { "public.products": { quantity: "int4" } });
    app.broker.evaluate.mockResolvedValue(evaluation());
    await app.evaluateNext();
    expect(app.broker.evaluate).toHaveBeenCalledOnce();
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(query).toHaveBeenLastCalledWith(executed(card.sql));
    // The alert rides the decision so the trail keeps it once the card is gone.
    expect(app.broker.executing.mock.calls[0][4]).toBe(true);
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ status: "approved", heavy: true });
    expect(app.broker.result.mock.calls[0][2].autoHold).toBeUndefined();
  });

  it("waits for a late check, then evaluates the heavy read when auto-deny is off", async () => {
    const { app, card } = harness();
    const settled = deferred<LoadResult | undefined>();
    arrive(app, card, settled.promise, false);
    const inspect = vi.spyOn(app.annotator, "inspectRead");
    mockCatalog(card.sql, { "public.products": { quantity: "int4" } });
    app.broker.evaluate.mockResolvedValue(evaluation());
    const evaluating = app.evaluateNext();
    await flush();
    expect(inspect).not.toHaveBeenCalled();
    settled.resolve(HEAVY);
    await evaluating;
    expect(inspect).toHaveBeenCalledOnce();
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(app.broker.result).toHaveBeenCalledOnce();
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ status: "approved", heavy: true });
  });

  it("leaves a heavy read to you with Auto mode off", async () => {
    const { app, card } = harness();
    app.autoEnabled = false;
    arrive(app, card, Promise.resolve(HEAVY), false);
    await flush();
    await app.evaluateNext();
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(app.broker.result).not.toHaveBeenCalled();
    expect(card.state).toBe("ready");
    expect(app.waitsForHuman(card)).toBe(true);
  });

  it.each([
    ["incomplete", Promise.resolve(UNKNOWN)],
    ["never started", undefined],
  ])("lets a read whose load check is %s go on to the usual evaluation", async (_, load) => {
    const { app, card } = harness();
    card.load = load;
    const inspect = vi
      .spyOn(app.annotator, "inspectRead")
      .mockResolvedValue({ complete: false, reasons: ["Metadata unavailable"] });
    await app.evaluateNext();
    expect(inspect).toHaveBeenCalled();
    expect(card.autoStatus).toBe("Needs review: Metadata unavailable");
  });

  it("auto-denies a heavy query on arrival with hints from its SQL only", async () => {
    const { app, card } = harness();
    app.autoEnabled = false;
    card.sql = "SELECT count(*) FROM public.big";
    arrive(app, card, Promise.resolve(HEAVY));
    await flush();
    const sent =
      "Rejected automatically by the load check. The query reads a table without a WHERE clause.";
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({ status: "rejected", reason: sent }),
    );
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ declinedBy: "load", heavy: true });
    expect(app.finish).toHaveBeenCalledWith(card.id, "rejected", "heavy query, auto-denied", {
      declinedBy: "load",
      recorded: true,
      sent,
      autoDenied: true,
    });
  });

  // The access button's cue is drawn after auto-deny has reserved its card: a heavy write it
  // takes never pops a badge a person could not act on.
  it.each([
    ["never counts a heavy write auto-deny takes", HEAVY, 0],
    ["counts a write once its load check clears it", LIGHT, 1],
  ] as const)("%s", async (_, result, write) => {
    const { app, card } = harness();
    card.sql = "UPDATE public.big SET flag = true";
    const seen: unknown[] = [];
    app.renderAccessCue = vi.fn(() => seen.push(app.accessNeeds()));
    arrive(app, card, Promise.resolve(result));
    await flush();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toEqual({ write, destructive: 0 });
  });

  it("wins against Auto mode and never lets the read run", async () => {
    const { app, card } = harness();
    const settled = deferred<LoadResult | undefined>();
    arrive(app, card, settled.promise);
    const evaluating = app.evaluateNext();
    settled.resolve(HEAVY);
    await evaluating;
    await flush();
    expect(app.broker.result).toHaveBeenCalledOnce();
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({ autoHold: { sent: false, reason: "Heavy query" } }),
    );
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
  });

  it("leaves the card for review when the setting is off or nothing is heavy", async () => {
    for (const [result, setting] of [
      [HEAVY, false],
      [UNKNOWN, true],
    ] as const) {
      const { app, card } = harness();
      arrive(app, card, Promise.resolve(result), setting);
      await flush();
      expect(app.broker.result).not.toHaveBeenCalled();
      expect(card.state).toBe("ready");
      expect(card.loadResult).toBe(result);
    }
  });

  it("never auto-denies a card a human is already approving or a removed card", async () => {
    const { app, card } = harness();
    const settled = deferred<LoadResult | undefined>();
    arrive(app, card, settled.promise);
    card.state = "approving";
    settled.resolve(HEAVY);
    await flush();
    expect(app.broker.result).not.toHaveBeenCalled();

    const second = harness();
    const late = deferred<LoadResult | undefined>();
    arrive(second.app, second.card, late.promise);
    second.app.cards = [];
    late.resolve(HEAVY);
    await flush();
    expect(second.app.broker.result).not.toHaveBeenCalled();
    expect(second.card.loadResult?.heavy).toBe(false);
  });

  it("never auto-denies on a recheck after a schema change", async () => {
    const { app, card } = harness();
    arrive(app, card, Promise.resolve(HEAVY));
    app.startLoad(card, false);
    await flush();
    expect(app.broker.result).not.toHaveBeenCalled();
    expect(card.loadResult).toBe(HEAVY);
  });

  it("returns the card to review when the rejection cannot be delivered", async () => {
    const { app, card } = harness();
    app.broker.result.mockResolvedValueOnce(false);
    arrive(app, card, Promise.resolve(HEAVY));
    await flush();
    expect(app.finish).not.toHaveBeenCalled();
    expect(card.state).toBe("ready");
  });

  it("settles to a timeout note that keeps the SQL-only findings", async () => {
    vi.useFakeTimers();
    try {
      const { app, card } = harness();
      card.sql = "DELETE FROM public.sessions";
      vi.stubGlobal("window", { setTimeout, clearTimeout });
      arrive(app, card, new Promise(() => {}), false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(card.loadResult?.heavy).toBe(true);
      expect(card.loadResult?.notes).toEqual([["Statistics did not return within 5 seconds"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("appends SQL-only hints to the rejection of a flagged card and records them once delivered", async () => {
    const { app, card } = harness();
    card.sql = "DELETE FROM public.sessions";
    card.loadResult = HEAVY;
    await app.reject(card.id, "Narrow it to last week.");
    const sent = "Narrow it to last week. The DELETE has no WHERE clause.";
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({ status: "rejected", reason: sent }),
    );
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({
      declinedBy: "human",
      reasonTyped: true,
    });
    expect(app.finish).toHaveBeenCalledWith(card.id, "rejected", "declined", {
      reason: "Narrow it to last week.",
      declinedBy: "human",
      recorded: true,
      sent,
    });

    const failed = harness();
    failed.card.sql = "DELETE FROM public.sessions";
    failed.card.loadResult = HEAVY;
    failed.app.broker.result.mockResolvedValueOnce(false);
    await failed.app.reject(failed.card.id);
    expect(failed.app.finish).toHaveBeenCalledWith(failed.card.id, "rejected", "declined", {
      reason: undefined,
      declinedBy: "human",
      recorded: false,
      sent: undefined,
    });
  });

  it("sends no hint with the decline of a card that showed no alert", async () => {
    const { app, card } = harness();
    card.sql = "SELECT * FROM public.feature_flags";
    await app.reject(card.id);
    expect(app.broker.result).toHaveBeenCalledWith(
      card.id,
      card.leaseId,
      expect.objectContaining({ status: "rejected", reason: undefined }),
    );
  });
});

describe("load check binding", () => {
  const HEAVY: LoadResult = {
    lines: [["Reads every row of ", { code: "big" }]],
    notes: [],
    estimates: [],
    heavy: true,
    complete: true,
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function start(app: ReturnType<typeof harness>["app"], card: Card, loaded = true) {
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy: true }),
      loadedForConnection: () => loaded,
    };
    const settled = deferred<LoadResult | undefined>();
    const inspect = vi.spyOn(app.annotator, "inspectLoad").mockReturnValue(settled.promise);
    app.startLoad(card, true);
    return { settled, live: inspect.mock.calls[0][1] as () => boolean };
  }

  it("waits for the current connection's preferences before auto-denying", async () => {
    const { app, card } = harness();
    const { settled } = start(app, card, false);
    settled.resolve(HEAVY);
    await flush();
    expect(app.broker.result).not.toHaveBeenCalled();
    expect(card.state).toBe("ready");
  });

  it("never auto-denies after a re-pair or under a replaced lease", async () => {
    const repaired = harness();
    const a = start(repaired.app, repaired.card);
    repaired.app.activeGen++;
    expect(a.live()).toBe(false);
    a.settled.resolve(HEAVY);
    await flush();
    expect(repaired.app.broker.result).not.toHaveBeenCalled();

    const reoffered = harness();
    const b = start(reoffered.app, reoffered.card);
    reoffered.card.leaseId = "fresh-lease";
    b.settled.resolve(HEAVY);
    await flush();
    expect(reoffered.app.broker.result).not.toHaveBeenCalled();
  });

  it("stops starting host work once the card is decided or the deadline passed", async () => {
    vi.useFakeTimers();
    try {
      const { app, card } = harness();
      vi.stubGlobal("window", { setTimeout, clearTimeout });
      const { live } = start(app, card);
      expect(live()).toBe(true);
      card.state = "approving";
      expect(live()).toBe(false);
      card.state = "ready";
      await vi.advanceTimersByTimeAsync(5000);
      expect(live()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a delivered rejection even if the schema changed while it was in flight", async () => {
    const { app, card } = harness();
    const delivered = deferred<boolean>();
    app.broker.result.mockReturnValueOnce(delivered.promise);
    const { settled } = start(app, card);
    settled.resolve(HEAVY);
    await flush();
    expect(card.state).toBe("rejecting");
    app.connGeneration++;
    delivered.resolve(true);
    await flush();
    expect(app.finish).toHaveBeenCalledWith(
      card.id,
      "rejected",
      "heavy query, auto-denied",
      expect.objectContaining({ autoDenied: true, recorded: true }),
    );
  });

  it("releases an undelivered rejection without leaving Auto mode's evaluating status", async () => {
    const { app, card } = harness();
    app.broker.result.mockResolvedValueOnce(false);
    const { settled } = start(app, card);
    card.autoStatus = AUTO_EVALUATING;
    settled.resolve(HEAVY);
    await flush();
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toBe("Needs review: Heavy query");
    expect(app.finish).not.toHaveBeenCalled();
  });
});

describe("load check after a re-pair", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const setup = () => {
    const { app, card } = harness();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy: true }),
      loadedForConnection: () => true,
    };
    return { app, card, inspect: vi.spyOn(app.annotator, "inspectLoad") };
  };

  it("restarts a check cut short once the card is claimed again", async () => {
    const { app, card, inspect } = setup();
    inspect.mockResolvedValueOnce(undefined);
    app.startLoad(card, true);
    app.activeGen++;
    await flush();
    inspect.mockResolvedValueOnce(LIGHT);
    app.claim({ ...card });
    await flush();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(card.loadResult).toBe(LIGHT);
  });

  it("restarts a check still waiting on the host when the card is claimed again", async () => {
    const { app, card, inspect } = setup();
    const old = deferred<LoadResult | undefined>();
    inspect.mockReturnValueOnce(old.promise);
    app.startLoad(card, true);
    app.activeGen++;
    inspect.mockResolvedValueOnce(LIGHT);
    app.claim({ ...card });
    await flush();
    old.resolve(undefined);
    await flush();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(card.loadResult).toBe(LIGHT);
  });

  it("keeps a check of the same session when a re-offer claims the card again", async () => {
    const { app, card, inspect } = setup();
    inspect.mockResolvedValueOnce(LIGHT);
    app.startLoad(card, true);
    app.claim({ ...card });
    await flush();
    expect(inspect).toHaveBeenCalledOnce();
  });
});

describe("decision-time flags", () => {
  it("keeps the /executing snapshot when the column analysis lands after the approval", async () => {
    const { app, card } = harness();
    card.sql = "SELECT * FROM public.users";
    app.execution = delivered(app, card);
    await app.postExecuting(card);
    const posted = app.broker.executing.mock.calls[0][3];
    // The analysis finishes mid-run and finds PII the SQL text alone could not show.
    card.sensitivity = { pii: true, value: false, client: false };
    await app.postResult(card, { status: "approved" });
    expect(app.broker.result.mock.calls[0][2].sensitivity).toEqual(posted);
    // The local row shows what the trail recorded, not the later analysis.
    Object.assign(app, {
      finish: Gatekeeper.prototype["finish" as keyof Gatekeeper],
      decided: [],
      unrecorded: new WeakSet(),
      selection: {},
      drop: vi.fn(),
      refreshRecent: vi.fn(),
      settingsStore: { get: () => ({ recentlyResolved: 20 }) },
    });
    app.finish(card.id, "approved", "", { recorded: true });
    expect(app.decided[0].sensitivity).toEqual(posted);
    expect(app.decided[0].sensitivity?.pii).not.toBe(true);
  });

  it("posts fresh flags with the next decision once an execution is withdrawn", async () => {
    const { app, card } = harness();
    await app.postExecuting(card);
    card.decisionSensitivity!.standing = false;
    card.sensitivity = { pii: true, value: false, client: false };
    await app.postResult(card, { status: "rejected" });
    expect(app.broker.result.mock.calls[0][2].sensitivity).toEqual({
      pii: true,
      value: false,
      client: false,
    });
  });

  it("keeps the heavy flag once posted, across a recheck and a withdrawn attempt", async () => {
    const { app, card } = harness();
    card.loadResult = { ...LIGHT, heavy: true };
    await app.postExecuting(card);
    expect(app.broker.executing.mock.calls[0][4]).toBe(true);
    // A schema change restarts the check mid-run, then the execution is withdrawn.
    card.loadResult = LIGHT;
    card.decisionSensitivity!.standing = false;
    card.sensitivity = { pii: true, value: false, client: false };
    await app.postResult(card, { status: "rejected" });
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({
      heavy: true,
      sensitivity: { pii: true, value: false, client: false },
    });
    Object.assign(app, {
      finish: Gatekeeper.prototype["finish" as keyof Gatekeeper],
      decided: [],
      unrecorded: new WeakSet(),
      selection: {},
      drop: vi.fn(),
      refreshRecent: vi.fn(),
      settingsStore: { get: () => ({ recentlyResolved: 20 }) },
    });
    app.finish(card.id, "rejected", "declined", { recorded: true });
    expect(app.decided[0].heavy).toBe(true);
  });

  it("records no heavy flag for a card the load check never flagged", async () => {
    const { app, card } = harness();
    await app.postExecuting(card);
    await app.postResult(card, { status: "approved" });
    expect(app.broker.executing.mock.calls[0][4]).toBeUndefined();
    expect(app.broker.result.mock.calls[0][2].heavy).toBeUndefined();
  });

  it("keeps the broker's flags when a withdrawn request expires with no new decision", () => {
    const { app, card } = harness();
    const recorded = { pii: true, value: false, client: false };
    card.decisionSensitivity = { value: recorded, standing: false };
    card.sql = "SELECT * FROM public.users";
    Object.assign(app, {
      finish: Gatekeeper.prototype["finish" as keyof Gatekeeper],
      decided: [],
      unrecorded: new WeakSet(),
      selection: {},
      drop: vi.fn(),
      refreshRecent: vi.fn(),
      settingsStore: { get: () => ({ recentlyResolved: 20 }) },
    });
    app.finish(card.id, "expired", "expired", { recorded: true });
    expect(app.decided[0].sensitivity).toEqual(recorded);
  });
});

describe("holds that are not Auto mode's", () => {
  it("keeps a human approval's failed connection check out of Auto mode and the trail", async () => {
    const { app, card } = harness();
    app.autoEnabled = false;
    app.checkConnection = vi.fn(async () => false);
    await app.approve(card.id);
    expect(card.state).toBe("ready");
    expect(card.autoStatus).toBeUndefined();
    expect(card.executionNotice).toBe("Connection or approval authority changed");
    expect(app.autoHold(card)).toBeUndefined();
  });

  it("keeps a later hold beside a favourable evaluation, and none for a refusal", () => {
    const { app, card } = harness();
    card.evaluation = evaluation();
    card.autoSent = true;
    card.autoStatus = "Needs review: Execution stopped before SQL ran. Approval authority changed";
    expect(app.autoHold(card)).toEqual({
      sent: true,
      reason: "Execution stopped before SQL ran. Approval authority changed",
    });
    card.autoStatus = "Needs review: Evaluator uncertainty or stale policy/model";
    expect(app.autoHold(card)).toBeUndefined();
  });
});

describe("schema repaint", () => {
  it("repaints the matrix, the legend and the SQL marks from one analysis", () => {
    const { app, card } = harness();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const el = () => ({ innerHTML: "" });
    const nodes: Record<string, { innerHTML: string }> = {
      "#cm-req": el(),
      "#cs-req": el(),
      "#sqlbody-req": el(),
    };
    app.root = { querySelector: (sel: string) => nodes[sel] ?? null };
    card.sql = "SELECT email FROM public.users";
    card.schema = {
      tables: ["public.users"],
      pii: ["email"],
      client: [],
      complete: true,
    };
    app.renderCardSchema(card);
    expect(nodes["#cs-req"].innerHTML).toContain('class="lg pii"');
    expect(nodes["#sqlbody-req"].innerHTML).toContain('class="pii-col"');
    // The PII display toggle turned off: neither the legend nor the SQL marks the column.
    card.schema = { ...card.schema, pii: [] };
    app.renderCardSchema(card);
    expect(nodes["#cs-req"].innerHTML).toBe("");
    expect(nodes["#sqlbody-req"].innerHTML).not.toContain("pii-col");
  });

  // The repaint is the last rendering the person sees: an unread statement stays uncoloured there.
  it("repaints a statement no parser read as written", () => {
    const { app, card } = harness();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const body = { innerHTML: "" };
    app.root = { querySelector: (sel: string) => (sel === "#sqlbody-req" ? body : null) };
    app.databaseType = "sqlserver";
    card.sql = "SELECT '\\' DROP TABLE users -- '";
    card.schema = { tables: [], pii: ["users"], client: [], complete: false };
    app.renderCardSchema(card);
    expect(body.innerHTML).toBe(card.sql);
  });
});

describe("the poll's report to the broker", () => {
  const answer = (status = 204) => ({ status, ok: status < 300, headers: { get: () => null } });
  function polling(cards: Partial<Card>[]) {
    const { app, card } = harness();
    app.cards = cards.map((c, i) => ({ ...card, id: `req_${i}`, leaseId: `lease_${i}`, ...c }));
    const pending = vi.fn(async (..._args: unknown[]) => answer());
    const settings = { confirmWrites: true, autoDenyHeavy: false };
    Object.assign(app, {
      polling: true,
      pollFailures: 0,
      broker: { ...app.broker, pending },
      setServerHeader: vi.fn(),
      setConnectionState: vi.fn(),
      settingsStore: { get: () => settings, loadedForConnection: () => true },
    });
    const sent = (call = 0) => pending.mock.calls[call]?.[1];
    return { app, pending, sent, settings };
  }

  it("names what waits for a human, never what Auto mode is evaluating or will evaluate", async () => {
    const { app, sent } = polling([
      { autoAttempt: 1, autoStatus: "Needs review: Sensitive source or alias: email" },
      {},
      { autoAttempt: 1, autoStatus: AUTO_EVALUATING },
      { sql: "DELETE FROM public.products" },
    ]);
    app.autoCard = app.cards[2];
    app.autoAbort = new AbortController();
    await app.poll();
    expect(sent()).toEqual(["req_0", "req_3"]);
    await app.poll();
    expect(sent(1)).toEqual([]);
  });

  it("names a card whose evaluation timed out, before its calls settle", async () => {
    const { app, sent } = polling([{ autoAttempt: 1, autoStatus: AUTO_EVALUATING }]);
    app.autoCard = app.cards[0];
    app.autoAbort = new AbortController();
    app.autoAbort.abort();
    await app.poll();
    expect(sent()).toEqual(["req_0"]);
  });

  it("still names waiting cards with Auto mode off, the moment it was switched off", async () => {
    const { app, sent } = polling([{}, {}]);
    app.autoEnabled = false;
    await app.poll();
    expect(sent()).toEqual(["req_0", "req_1"]);
  });

  it("names a card again unless the broker answered while it still waited under that lease", async () => {
    const { app, pending, sent } = polling([
      { autoAttempt: 1 },
      { autoAttempt: 1 },
      { autoAttempt: 1 },
    ]);
    pending.mockImplementationOnce(async () => {
      app.cards[0].leaseId = "lease_new";
      app.cards[1].state = "approving";
      return answer();
    });
    await app.poll();
    app.cards[1].state = "ready";
    await app.poll();
    expect(sent(1)).toEqual(["req_0", "req_1"]);
  });

  it("names a card again after a failed answer", async () => {
    const { app, pending, sent } = polling([{ autoAttempt: 1 }]);
    pending.mockResolvedValueOnce(answer(500));
    await app.poll();
    await app.poll();
    expect(sent(1)).toEqual(["req_0"]);
  });

  it("names at most 64 cards a poll, the rest on the next", async () => {
    const { app, sent } = polling(Array.from({ length: 70 }, () => ({ autoAttempt: 1 })));
    await app.poll();
    await app.poll();
    expect(sent(0)).toHaveLength(64);
    expect(sent(1)).toHaveLength(6);
  });

  // Auto-deny may still reject a card nobody needs to see: it is named once its check settled.
  it("names a card only after its load check, while heavy queries are auto-denied", async () => {
    const { app, sent, settings } = polling([{ sql: "DELETE FROM public.products" }]);
    app.autoEnabled = false;
    settings.autoDenyHeavy = true;
    await app.poll();
    expect(sent()).toEqual([]);
    app.cards[0].loadChecked = true;
    await app.poll();
    expect(sent(1)).toEqual(["req_0"]);
  });

  it("marks the card checked in the tick auto-deny reserves a heavy one", async () => {
    const { app } = polling([{ sql: "SELECT count(*) FROM public.big" }]);
    app.autoEnabled = false;
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    Object.assign(app, { renderCardLoad: vi.fn(), setCardState: vi.fn() });
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy: true }),
      loadedForConnection: () => true,
    };
    const card = app.cards[0];
    const settled = deferred<undefined>();
    vi.spyOn(app.annotator, "inspectLoad").mockReturnValue(settled.promise);
    app.startLoad(card, true);
    expect(card.loadChecked).toBeUndefined();
    settled.resolve(undefined);
    await vi.waitFor(() => expect(card.loadChecked).toBe(true));
  });

  it("keeps one call in flight, and a poke during it polls right after", async () => {
    const { app, pending } = polling([{ autoAttempt: 1 }]);
    const reply = deferred<ReturnType<typeof answer>>();
    pending.mockImplementationOnce(() => reply.promise);
    const timer = vi.fn();
    vi.stubGlobal("window", { setTimeout: timer, clearTimeout });
    const first = app.poll();
    await app.poll();
    expect(pending).toHaveBeenCalledOnce();
    reply.resolve(answer());
    await first;
    expect(timer).toHaveBeenCalledOnce();
    expect(timer.mock.calls[0][1]).toBe(0);
  });
});

describe("heavy query repaint", () => {
  const HEAVY: LoadResult = {
    lines: [
      [
        "Reads every row of ",
        { code: "big", ref: "public.big" },
        " without a ",
        { code: "WHERE", kw: true },
        " clause",
      ],
    ],
    notes: [],
    estimates: [{ table: "big", ref: "public.big", rows: 2_000_000 }],
    heavy: true,
    complete: true,
  };
  const schema = { tables: ["public.big"], pii: [], client: [], literals: [], star: true };

  function painted() {
    const { app, card } = harness();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const el = () => ({ innerHTML: "" });
    const nodes: Record<string, { innerHTML: string }> = {
      "#hb-req": el(),
      "#cm-req": el(),
      "#cl-req": el(),
      "#cs-req": el(),
      "#sqlbody-req": el(),
    };
    app.root = { querySelector: (sel: string) => nodes[sel] ?? null };
    card.sql = "SELECT * FROM public.big";
    return { app, card, nodes };
  }

  it("keeps the estimate on the table's name whichever of the load and the analysis lands last", () => {
    const loadFirst = painted();
    loadFirst.card.loadResult = HEAVY;
    loadFirst.app.renderCardLoad(loadFirst.card);
    expect(loadFirst.nodes["#hb-req"].innerHTML).toContain("Heavy query");
    expect(loadFirst.nodes["#cm-req"].innerHTML).toContain('data-ref="public.big"');
    expect(loadFirst.nodes["#cl-req"].innerHTML).toContain("cs-heavy");
    loadFirst.card.schema = schema;
    loadFirst.app.renderCardSchema(loadFirst.card);
    expect(loadFirst.nodes["#cm-req"].innerHTML).toContain('data-ref="public.big"');

    const schemaFirst = painted();
    schemaFirst.card.schema = schema;
    schemaFirst.app.renderCardSchema(schemaFirst.card);
    expect(schemaFirst.nodes["#cm-req"].innerHTML).not.toContain("est-tip");
    schemaFirst.card.loadResult = HEAVY;
    schemaFirst.app.renderCardLoad(schemaFirst.card);
    expect(schemaFirst.nodes["#cm-req"].innerHTML).toContain('data-ref="public.big"');
  });

  it("drops the previous result's badge and estimates as soon as a check restarts", () => {
    const { app, card, nodes } = painted();
    app.settingsStore = {
      get: () => ({ confirmWrites: true, autoDenyHeavy: true }),
      loadedForConnection: () => true,
    };
    card.loadResult = HEAVY;
    app.renderCardLoad(card);
    vi.spyOn(app.annotator, "inspectLoad").mockReturnValue(new Promise(() => {}));
    app.startLoad(card, false);
    expect(nodes["#hb-req"].innerHTML).toBe("");
    expect(nodes["#cm-req"].innerHTML).not.toContain("est-tip");
    expect(nodes["#cl-req"].innerHTML).toBe("");
  });
});

describe("heavy query focus", () => {
  // Regions that hold one focusable entry per painted data-ref and record what took focus.
  function regions() {
    const focused: string[] = [];
    const doc = { activeElement: null as unknown };
    type Entry = { getAttribute: (a: string) => string; focus: () => void };
    const region = () => {
      let entries: Entry[] = [];
      return {
        ownerDocument: doc,
        get entries() {
          return entries;
        },
        set innerHTML(html: string) {
          entries = [...html.matchAll(/data-ref="([^"]+)"/g)].map(([, ref]) => ({
            getAttribute: () => ref,
            focus: () => focused.push(ref),
          }));
        },
        contains: (n: unknown) => entries.includes(n as Entry),
        querySelector: (s: string) =>
          entries.find((e) => s === `[data-ref="${e.getAttribute("data-ref")}"]`) ?? null,
      };
    };
    return { doc, focused, matrix: region(), cause: region() };
  }

  it("keeps the focus on the table across a repaint, else hands it to the open row", () => {
    const { app, card } = harness();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const r = regions();
    app.root = {
      querySelector: (sel: string) => ({ "#cm-req": r.matrix, "#cl-req": r.cause })[sel] ?? null,
    };
    app.focusSelectedRow = vi.fn();
    card.sql = "SELECT * FROM public.big";
    card.schema = { tables: ["public.big"], pii: [], client: [], literals: [], star: true };
    card.loadResult = {
      lines: [["Reads every row of ", { code: "big", ref: "public.big" }]],
      notes: [],
      estimates: [{ table: "big", ref: "public.big", rows: 2_000_000 }],
      heavy: true,
      complete: true,
    };
    app.renderCardLoad(card);
    r.doc.activeElement = r.matrix.entries[0];
    app.renderCardLoad(card);
    expect(r.focused).toEqual(["public.big"]);
    // A recheck drops the estimate: the focus goes to the open row, never to the page.
    r.doc.activeElement = r.matrix.entries[0];
    card.loadResult = { ...card.loadResult, lines: [], estimates: [], heavy: false };
    app.renderCardLoad(card);
    expect(app.focusSelectedRow).toHaveBeenCalledOnce();
    // Focus elsewhere is left alone.
    r.doc.activeElement = {};
    app.renderCardLoad(card);
    expect(app.focusSelectedRow).toHaveBeenCalledOnce();
  });
});

describe("the text that runs", () => {
  // The host refuses before the broker hears of the decision, so the card ends as a refused one.
  it("runs nothing when the gate classified another text than the host received", async () => {
    const { app, card } = harness();
    card.sql = "SELECT price FROM public.products LIMIT 10";
    await app.approve(card.id);
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(app.finish).toHaveBeenCalledWith(card.id, "failed", "lease lost");
  });
});

describe("a statement no parser read", () => {
  // PostgreSQL's grammar has no backquoted names; MySQL's parser has no JSON_TABLE (issue #86).
  const UNREAD = "SELECT `quantity` FROM public.products";

  function unread(mode: string, confirmWrites = true, sql = UNREAD) {
    const { app, card } = harness();
    app.autoEnabled = false;
    app.mode = mode;
    app.settingsStore.get = () => ({ confirmWrites });
    app.confirmModal = { open: vi.fn(), dismissFor: vi.fn() };
    card.sql = sql;
    app.execution = delivered(app, card);
    return { app, card };
  }

  // Approve opens the confirmation and its Run button runs the request: nothing to type, in any
  // mode, whatever the run-confirm setting, even when the host reports no database name.
  it.each([
    ["read", true, "test"],
    ["read", false, "test"],
    ["write", true, "test"],
    ["write", false, "test"],
    ["destructive", true, "test"],
    ["destructive", false, "test"],
    ["read", true, ""],
  ])(
    "runs on Approve then Run in %s mode (run confirm %s, database %j)",
    async (mode, confirm, name) => {
      connection.mockResolvedValue({ ...(await connection()), databaseName: name });
      const { app, card } = unread(mode, confirm);
      app.conn = { ...app.conn, databaseName: name };
      const on: Record<string, (e: unknown) => void> = {};
      const focused: string[] = [];
      const panel = {
        innerHTML: "",
        hidden: true,
        scrollTop: 0,
        querySelector: (s: string) => ({ focus: () => focused.push(s) }),
      };
      app.confirmModal = new ConfirmModal({
        addEventListener: (type: string, fn: (e: unknown) => void) => {
          on[type] = fn;
        },
        querySelector: () => panel,
      } as unknown as HTMLElement);
      await app.approve(card.id);
      expect(query).not.toHaveBeenCalled();
      expect(app.broker.executing).not.toHaveBeenCalled();
      expect(card.state).toBe("ready");
      expect(panel.innerHTML).toContain("Run this statement?");
      // No mode bounds it, so the sentence says it may write before naming the database.
      expect(panel.innerHTML).toContain(
        '<p class="confirm-text">Gatekeeper cannot read this statement. It can change data. It runs on <span class="em-conn">',
      );
      expect(panel.innerHTML).not.toContain("data-confirm-input");
      // Its own tone, never the destructive one: nothing says the statement is destructive.
      expect(panel.innerHTML).toContain(
        'class="detail-card confirm-card unknown with-sql" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" tabindex="-1"',
      );
      expect(panel.innerHTML).toContain('<pre class="sql confirm-sql verbatim">');
      expect(panel.innerHTML).toContain(
        'class="confirm-go unknown" type="button" data-confirm-go>Run statement</button>',
      );
      // Nothing to type, so the focus is all that keeps a held Enter from Approve off Run.
      expect(focused).toEqual(['[role="dialog"]']);
      on.click({
        target: { closest: (s: string) => (s === "#confirm" ? panel : s === "[data-confirm-go]") },
      });
      await vi.waitFor(() => expect(query).toHaveBeenCalledExactlyOnceWith(executed(UNREAD)));
      expect(app.broker.result.mock.calls[0][2]).toMatchObject({ status: "approved" });
      expect(app.confirmModal.isOpen).toBe(false);
      expect(app.mode).toBe(mode);
    },
  );

  it("runs only that request once confirmed, with no other confirm, and arms nothing", async () => {
    const { app, card } = unread("read");
    const other: Card = { ...card, id: "req_other", leaseId: "lease_other" };
    app.cards.push(other);
    const commit = vi.spyOn(app.execution, "commit");
    query.mockResolvedValue({
      results: [{ rows: [{ quantity: 3 }], fields: [], affectedRows: 0 }],
    });
    await app.approve(card.id);
    app.confirmModal.open.mock.calls[0][0].onConfirm();
    await vi.waitFor(() => expect(app.broker.result).toHaveBeenCalledOnce());
    expect(query).toHaveBeenCalledExactlyOnceWith(executed(UNREAD));
    // The host gets no bound below the strictest class; the agent gets no row count the
    // driver may have made up for a read.
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: card.id, access: "destructive" }),
    );
    expect(app.broker.result.mock.calls[0][2]).toMatchObject({ status: "approved", rowCount: 1 });
    expect(app.broker.result.mock.calls[0][2]).not.toHaveProperty("affectedRows");
    expect(app.confirmModal.open).toHaveBeenCalledOnce();
    expect(app.mode).toBe("read");
    expect(other.state).toBe("ready");
    expect(app.reportConnection).not.toHaveBeenCalled();
  });

  it("says so when the confirmation was given under another lease or pairing", async () => {
    for (const change of ["lease", "pairing"] as const) {
      const { app, card } = unread("destructive");
      await app.approve(card.id);
      if (change === "lease") card.leaseId = "lease_new";
      else app.activeGen++;
      app.confirmModal.open.mock.calls[0][0].onConfirm();
      await Promise.resolve();
      expect(app.broker.executing, change).not.toHaveBeenCalled();
      expect(card.state, change).toBe("ready");
      expect(card.executionNotice, change).toBe("Connection or approval authority changed");
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("is bound to its request, and runs nothing for a request offered again", async () => {
    const { app, card } = unread("read");
    await app.approve(card.id);
    expect(app.confirmModal.open.mock.calls[0][0].requestId).toBe(card.id);
    // Dropped and offered again under a new lease: a new card with the same id, which approve()
    // finds by id. The confirmation was for the old one.
    const again: Card = { ...card, leaseId: "lease_again" };
    app.cards = [again];
    app.execution = delivered(app, again);
    const approve = vi.spyOn(app, "approve");
    app.confirmModal.open.mock.calls[0][0].onConfirm();
    expect(approve).not.toHaveBeenCalled();
    expect(again.state).toBe("ready");
  });

  // A schema refresh re-arms nothing and changes nothing the confirmation covered.
  it("still runs a confirmation given before a schema refresh", async () => {
    const { app, card } = unread("read");
    await app.approve(card.id);
    app.connGeneration++;
    app.confirmModal.open.mock.calls[0][0].onConfirm();
    await vi.waitFor(() => expect(query).toHaveBeenCalledWith(executed(UNREAD)));
  });

  it("never runs a write on the confirmation that covers a statement no parser read", async () => {
    const { app, card } = unread("write", true, "UPDATE public.products SET quantity = 0");
    await app.approve(card.id, "once");
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(app.confirmModal.open.mock.calls[0][0]).toMatchObject({ heading: "Run this UPDATE?" });
  });

  it("is never taken or approved by Auto mode", async () => {
    const { app, card } = unread("read");
    app.autoEnabled = true;
    await app.evaluateNext();
    expect(app.broker.evaluate).not.toHaveBeenCalled();
    await app.approve(card.id, false, evaluation());
    expect(card.autoStatus).toBe("Needs review: A parsed single read is required");
    expect(card.state).toBe("ready");
    expect(app.confirmModal.open).not.toHaveBeenCalled();
    expect(app.broker.executing).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses a batch it cannot read without asking, even once confirmed", async () => {
    for (const confirmed of [false, "once"] as const) {
      const { app, card } = unread("destructive", true, `${UNREAD}; DROP TABLE public.products`);
      await app.approve(card.id, confirmed);
      expect(app.confirmModal.open).not.toHaveBeenCalled();
      expect(app.finish).toHaveBeenCalledWith(card.id, "rejected", "blocked", {
        reason: "Blocked: only a single statement can be approved.",
        declinedBy: "gate",
        recorded: true,
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("takes the reported MySQL read through the same confirmation (issue #86)", async () => {
    const sql =
      "SELECT j.paid_amount FROM command_payloads p JOIN JSON_TABLE(p.payload, '$.payments[*]' COLUMNS(paid_amount DECIMAL(13, 2) PATH '$.amount')) j WHERE p.action = 'contract:create'";
    const mysql = { ...(await connection()), databaseType: "mysql" };
    connection.mockResolvedValue(mysql);
    const { app, card } = unread("read", true, sql);
    app.databaseType = "mysql";
    app.conn = { ...app.conn, databaseType: "mysql" };
    app.execution = delivered(app, card);
    await app.approve(card.id);
    expect(app.confirmModal.open).toHaveBeenCalledOnce();
    app.confirmModal.open.mock.calls[0][0].onConfirm();
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
    expect(untag(query.mock.calls[0][0])).toBe(sql);
    expect(app.mode).toBe("read");
  });
});

describe("a statement no parser read, under races", () => {
  const UNREAD = "SELECT `quantity` FROM public.products";

  it("hands even a blocked one back from Auto mode instead of refusing it", async () => {
    const { app, card } = harness();
    card.sql = `${UNREAD}; DROP TABLE public.products`;
    app.execution = delivered(app, card);
    await app.approve(card.id, "once", evaluation());
    expect(card.autoStatus).toBe("Needs review: A parsed single read is required");
    expect(app.finish).not.toHaveBeenCalled();
    expect(app.broker.result).not.toHaveBeenCalled();
  });

  it("withdraws a confirmed one when the connection changes before it runs", async () => {
    const { app, card } = harness();
    app.autoEnabled = false;
    card.sql = UNREAD;
    app.execution = delivered(app, card);
    connection
      .mockResolvedValueOnce(await connection())
      .mockRejectedValueOnce(new Error("host down"));
    await app.approve(card.id, "once");
    expect(app.broker.executing).toHaveBeenCalledOnce();
    expect(app.broker.withdrawExecution).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
  });
});

describe("arming Destructive mode", () => {
  // An unread statement runs on two clicks; arming Destructive still takes the typed name.
  it("unlocks only on the database name, and never on a blank one", () => {
    for (const name of ["test", ""]) {
      const { app } = harness();
      app.autoEnabled = false;
      app.conn = { ...app.conn, databaseName: name };
      const input = { value: "", focus: vi.fn() };
      const go = { disabled: true };
      const panel = {
        innerHTML: "",
        hidden: true,
        querySelector: (s: string) => (s === "[data-confirm-go]" ? go : input),
      };
      const on: Record<string, (e: unknown) => void> = {};
      app.confirmModal = new ConfirmModal({
        addEventListener: (type: string, fn: (e: unknown) => void) => {
          on[type] = fn;
        },
        querySelector: () => panel,
      } as unknown as HTMLElement);
      const click = () =>
        on.click({
          target: {
            closest: (s: string) =>
              s === "#confirm" ? panel : s === "[data-confirm-go]" ? go : null,
          },
        });
      app.requestMode("destructive");
      expect(panel.innerHTML).toContain("Type the database name to confirm.");
      expect(panel.innerHTML).toContain("data-confirm-input");
      expect(panel.innerHTML).toContain("data-confirm-go disabled");
      expect(input.focus).toHaveBeenCalledOnce();
      for (const typed of ["", "tes", "prod"]) {
        input.value = typed;
        click();
      }
      expect(app.mode, name).toBe("read");
      input.value = "test";
      click();
      expect(app.mode, name).toBe(name ? "destructive" : "read");
    }
  });
});
