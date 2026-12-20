import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@beekeeperstudio/plugin", () => ({
  appStorage: { getItem: vi.fn(async () => null), setItem: vi.fn() },
  log: { error: vi.fn() },
  addNotificationListener: vi.fn(),
  broadcast: {},
  clipboard: {},
  getColumns: vi.fn(),
  getConnectionInfo: vi.fn(),
  openExternal: vi.fn(),
  runQuery: vi.fn(),
  setTabTitle: vi.fn(),
}));
vi.mock("./anim", () => ({ enter: vi.fn(), reveal: vi.fn(), pulse: vi.fn() }));
// A collection that takes a turn, as a real one does over many host round trips.
vi.mock("./schema-collect", () => ({
  collectSchema: vi.fn(async (connectionName: string, scope: string) => {
    await Promise.resolve();
    return { connectionName, scope, access: true, tables: [], excludedSchemas: [] };
  }),
}));

import type { Card } from "../../ui/src/types";
import { Gatekeeper } from "./app";
import { BrokerClient } from "./net/broker";

const CONN = {
  id: 1,
  connectionName: "app",
  databaseType: "postgresql",
  databaseName: "app",
  schema: "public",
  readOnly: false,
};

function card(id: string, state: Card["state"]): Card {
  return {
    id,
    sql: "SELECT 1",
    state,
    leaseId: `lease_${id}`,
    leaseExpiresAt: Date.now() + 30_000,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    sessionId: "s1",
    session: null,
  } as Card;
}

// The real poll, attach and standby over a broker stub; renders are stubbed but the root keeps
// what the standby screen writes, so its text is checked as the page would show it.
function harness() {
  const root = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const app = Object.create(Gatekeeper.prototype);
  const broker = {
    pending: vi.fn(),
    inflight: vi.fn(async () => []),
    postConnection: vi.fn(async () => {}),
    postSchema: vi.fn(async () => {}),
  };
  const claimed: { mode: string; autoEnabled: boolean }[] = [];
  Object.assign(app, {
    root,
    broker,
    polling: true,
    pollBusy: false,
    pollAgain: false,
    pollFailures: 0,
    cards: [],
    connGeneration: 0,
    activeGen: 0,
    schemaReportSeq: 0,
    conn: { ...CONN },
    connectionName: "app",
    databaseType: "postgresql",
    mode: "read",
    autoEnabled: false,
    autoGeneration: 0,
    autoDeferred: new Set(),
    denyDrafts: new Map(),
    connectionState: "connecting",
    settingsStore: { get: () => ({ schemaAccess: false }) },
    confirmModal: { dismissFor: vi.fn(), cancel: vi.fn() },
    setServerHeader: vi.fn(),
    setConnectionState: vi.fn(),
    releaseShell: vi.fn(),
    renderShell: vi.fn(),
    renderQueue: vi.fn(),
    renderAuto: vi.fn(),
    renderModeSurfaces: vi.fn(),
    refreshRecent: vi.fn(),
    claim: vi.fn((p: { id: string }) => {
      claimed.push({ mode: app.mode, autoEnabled: app.autoEnabled });
      app.cards.push(card(p.id, "ready"));
    }),
  });
  return { app, broker, root, claimed };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout: vi.fn(), clearTimeout: vi.fn() });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("attaching to the host lease", () => {
  it("re-adopts live cards at once and reports its context when a reload resumes the lease", async () => {
    const { app, broker } = harness();
    const live = { id: "req_live", sql: "SELECT 1", leaseId: "lease_live" };
    broker.inflight.mockResolvedValue([live] as never);
    broker.pending.mockResolvedValue({ status: 204, serverIdentity: null, generation: 4 });
    await app.poll();
    await flush();
    expect(broker.inflight).toHaveBeenCalledOnce();
    expect(app.claim).toHaveBeenCalledWith(live);
    expect(broker.postConnection).toHaveBeenCalledOnce();
    expect(broker.postSchema).toHaveBeenCalledWith(expect.objectContaining({ access: false }), 4);
    // The same generation on the next poll starts nothing again.
    await app.poll();
    await flush();
    expect(broker.inflight).toHaveBeenCalledOnce();
  });

  it("disarms what was armed before showing a proposal under another generation", async () => {
    const { app, broker, claimed } = harness();
    Object.assign(app, { attachedGeneration: 4, mode: "write", autoEnabled: true });
    const next = { id: "req_next", sql: "SELECT 2", leaseId: "lease_next" };
    broker.pending.mockResolvedValue({
      status: 200,
      serverIdentity: null,
      generation: 5,
      proposal: next,
    });
    await app.poll();
    expect(claimed).toEqual([{ mode: "read", autoEnabled: false }]);
    // A Write or Destructive confirmation left open would arm the new tenure on its click.
    expect(app.confirmModal.cancel).toHaveBeenCalled();
  });

  it("draws the agents strip again when the queue comes back from standby", () => {
    const { app } = harness();
    // Every node the shell wires answers like an element with nothing in it.
    const node = {
      addEventListener: vi.fn(),
      querySelector: () => null,
      children: [],
      hidden: true,
    };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const seen: string[] = [];
    Object.assign(app, {
      rosterSig: "[the strip before standby]",
      root: { innerHTML: "", querySelector: () => node, querySelectorAll: () => [] },
      headerHtml: () => "",
      resetInbox: vi.fn(),
      renderConnLabel: vi.fn(),
      renderArmed: vi.fn(),
      renderVersion: vi.fn(),
      applyTab: vi.fn(),
      renderSelection: vi.fn(),
      renderRoster: vi.fn(() => seen.push(app.rosterSig)),
    });
    // The harness stubs it on the instance; this test needs the real one.
    (Gatekeeper.prototype as unknown as { renderShell(): void }).renderShell.call(app);
    expect(seen).toEqual([""]);
  });

  it("drops a schema collected under the generation it lost", async () => {
    const { app, broker } = harness();
    Object.assign(app, {
      attachedGeneration: 4,
      settingsStore: { get: () => ({ schemaAccess: true }) },
    });
    const report = app.reportSchema();
    app.attachedGeneration = 5;
    await report;
    expect(broker.postSchema).not.toHaveBeenCalled();
    await app.reportSchema();
    expect(broker.postSchema).toHaveBeenCalledWith(expect.objectContaining({ access: true }), 5);
  });
});

describe("a card leaving the queue", () => {
  it("stays when its request is claimed again under a new lease during the exit", () => {
    const { app } = harness();
    const ending = card("req_ending", "rejecting");
    const row = { classList: { add: vi.fn() } };
    let exit: (() => void) | undefined;
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
      setTimeout: (fn: () => void) => {
        exit = fn;
      },
    });
    Object.assign(app, {
      cards: [ending],
      root: { querySelector: (s: string) => (s === '[data-row="req_ending"]' ? row : null) },
      selection: {},
      tab: "queue",
      unrecorded: new Set(),
      decided: [],
      settingsStore: { get: () => ({ schemaAccess: false, recentlyResolved: 5 }) },
    });
    app.finish(ending.id, "failed", "lease lost");
    expect(row.classList.add).toHaveBeenCalledWith("leaving");
    // The next poll claims the request again on the same card while the row fades out.
    ending.leaseId = "lease_again";
    exit?.();
    expect(app.cards).toEqual([ending]);
    expect(ending.state).toBe("ready");
    expect(app.decided).toEqual([]);
  });
});

describe("while another host holds the lease", () => {
  it("shows the standby screen, keeps polling, and gives up only what never ran", async () => {
    const { app, broker, root } = harness();
    const waiting = card("req_waiting", "ready");
    const running = card("req_running", "executing");
    Object.assign(app, {
      attachedGeneration: 4,
      mode: "write",
      autoEnabled: true,
      cards: [waiting, running],
    });
    broker.pending.mockResolvedValue({ status: 409, serverIdentity: null, standby: true });
    await app.poll();
    expect(root.innerHTML).toContain("<h1>Open somewhere else</h1>");
    expect(root.innerHTML).toContain(
      "<p>Only one Gatekeeper can approve at a time. This one takes over when the other closes.</p>",
    );
    expect(root.innerHTML).not.toContain("<button");
    expect(app.cards).toEqual([running]);
    expect([app.mode, app.autoEnabled]).toEqual(["read", false]);
    expect(window.setTimeout).toHaveBeenCalled();
    expect(app.setConnectionState).not.toHaveBeenCalled();
    // The lease comes free: the queue returns and starts as a fresh start does.
    broker.pending.mockResolvedValue({ status: 204, serverIdentity: null, generation: 5 });
    await app.poll();
    await flush();
    expect(app.renderShell).toHaveBeenCalledOnce();
    expect(broker.inflight).toHaveBeenCalledOnce();
    expect(broker.postSchema).toHaveBeenCalledWith(expect.anything(), 5);
  });

  it("answers a missing connection like an empty poll, then attaches once it has one", async () => {
    const { app, broker, root } = harness();
    broker.pending.mockResolvedValue({ status: 409, serverIdentity: null });
    await app.poll();
    expect(root.innerHTML).toBe("");
    expect(app.setConnectionState).toHaveBeenCalledWith("connected");
    expect(broker.inflight).not.toHaveBeenCalled();
    broker.pending.mockResolvedValue({ status: 204, serverIdentity: null, generation: 1 });
    await app.poll();
    await flush();
    expect(broker.inflight).toHaveBeenCalledOnce();
  });
});

describe("a start", () => {
  it("gives the client its connection before anything can start the first lease call", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ held: true, generation: 1, expiresAt: 0 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { app } = harness();
    app.broker = new BrokerClient({
      baseUrl: "http://localhost:9999",
      tokenKey: "gatekeeper.token",
      storage: { get: async () => null, set: async () => {} },
      open: vi.fn(),
      delivered: vi.fn(),
      renewed: vi.fn(),
      name: "Beekeeper Studio",
    });
    Object.assign(app, { pollRoster: vi.fn(), startTimers: vi.fn() });
    app.startQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:9999/host/lease");
    expect(JSON.parse(String(init.body))).toMatchObject({
      name: "Beekeeper Studio",
      connection: { connectionName: "app", databaseType: "postgresql", databaseName: "app" },
    });
  });

  it("publishes its connection before its first claim when it resumes its lease", async () => {
    // A resume: the server keeps the connection on file, which may be an older one.
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: url.includes("/pending") ? 204 : 200,
      headers: new Headers(),
      json: async () =>
        url.endsWith("/host/lease") ? { held: true, generation: 3, expiresAt: 0 } : { ok: true },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { app } = harness();
    app.broker = new BrokerClient({
      baseUrl: "http://localhost:9999",
      tokenKey: "gatekeeper.token",
      storage: { get: async () => null, set: async () => {} },
      open: vi.fn(),
      delivered: vi.fn(),
      renewed: vi.fn(),
    });
    Object.assign(app, { pollRoster: vi.fn(), startTimers: vi.fn() });
    app.startQueue();
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => url.includes("/pending"))).toBe(true),
    );
    const paths = fetchMock.mock.calls.map(([url]) => new URL(url).pathname);
    expect(paths.slice(0, 3)).toEqual(["/host/lease", "/connection", "/pending"]);
  });
});
