import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Card } from "../../ui/src/types";

const { connection, query } = vi.hoisted(() => ({
  connection: vi.fn(),
  query: vi.fn(),
}));
vi.mock("@beekeeperstudio/plugin", () => ({
  getConnectionInfo: connection,
  runQuery: query,
  appStorage: { getItem: vi.fn(), setItem: vi.fn() },
  log: { error: vi.fn() },
  addNotificationListener: vi.fn(),
  broadcast: {},
  clipboard: {},
  getColumns: vi.fn(),
  openExternal: vi.fn(),
  setTabTitle: vi.fn(),
}));
vi.mock("./anim", () => ({ enter: vi.fn(), reveal: vi.fn(), pulse: vi.fn() }));

import { host } from "#host";
import { Gatekeeper } from "./app";
import { dbLink } from "./render/dblink";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const row = (replica: boolean) => ({
  results: [{ fields: [], rows: [{ replica, session_read_only: false }] }],
});

const info = (databaseType = "postgresql", readOnlyMode = false, id = 1) => ({
  id,
  connectionName: "test",
  databaseType,
  databaseName: "test",
  defaultSchema: "public",
  readOnlyMode,
});

// The real check methods on an app whose host, broker and DOM boundaries are stubbed. The
// host keeps reporting the same connection unless a test says otherwise.
function harness(databaseType = "postgresql") {
  connection.mockResolvedValue(info(databaseType));
  const app = Object.create(Gatekeeper.prototype);
  Object.assign(app, {
    polling: true,
    paired: true,
    activeGen: 0,
    connGeneration: 0,
    autoBusy: false,
    cards: [] as Card[],
    mode: "read",
    databaseType,
    conn: {
      id: 1,
      connectionName: "test",
      databaseType,
      databaseName: "test",
      schema: "public",
      readOnly: false,
    },
    endpointRO: null,
    checkedAt: 0,
    nextCheckAt: 0,
    checkFailures: 0,
    checkError: null,
    checkInFlight: false,
    connEl: null,
    connHtml: "",
    statusHtml: "",
    layersHtml: "",
    root: { querySelector: () => null },
    renderQueue: vi.fn(),
    renderConnLabel: vi.fn(),
    reportConnection: vi.fn(),
  });
  return app;
}

// Lets the awaited host calls and the code after them run.
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  query.mockReset().mockResolvedValue(row(false));
  connection.mockReset();
  vi.stubGlobal("document", { visibilityState: "visible", activeElement: null });
  vi.stubGlobal("window", { innerHeight: 800 });
});

describe("periodic endpoint check", () => {
  it("runs one check when due, never stacks a second on a pending one, then waits 15 s", async () => {
    const app = harness();
    const pending = deferred<ReturnType<typeof row>>();
    query.mockReturnValueOnce(pending.promise);
    app.maybeCheckEndpoint();
    app.maybeCheckEndpoint();
    await settle();
    app.maybeCheckEndpoint();
    expect(query).toHaveBeenCalledOnce();
    pending.resolve(row(false));
    await settle();
    expect(app.checkInFlight).toBe(false);
    expect(app.nextCheckAt - app.checkedAt).toBe(15_000);
    expect(dbLink(app.dbCheck())).toBe("passed");
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledOnce();
  });

  it.each([
    ["unpaired after a 401", { paired: false }],
    ["not polling", { polling: false }],
  ])("does not check while %s", async (_, patch) => {
    const app = harness();
    Object.assign(app, patch);
    app.maybeCheckEndpoint();
    await settle();
    expect(query).not.toHaveBeenCalled();
  });

  it("does not check while the window is hidden", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    harness().maybeCheckEndpoint();
    await settle();
    expect(query).not.toHaveBeenCalled();
  });

  it("pauses while the Gatekeeper view has no size, and resumes once it is shown again", async () => {
    const app = harness();
    vi.stubGlobal("window", { innerHeight: 0 });
    app.maybeCheckEndpoint();
    await settle();
    expect(query).not.toHaveBeenCalled();
    vi.stubGlobal("window", { innerHeight: 640 });
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledOnce();
  });

  // A card stranded outside `ready` (tablesChanged or a 401 mid-approval) must not switch the
  // check off for the rest of the connection.
  it("keeps checking while a card is executing or Auto mode inspects the catalog", async () => {
    const app = harness();
    Object.assign(app, { autoBusy: true, cards: [{ state: "executing" }, { state: "posting" }] });
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledOnce();
  });

  it.each(["oracle", "redshift", "sqlite"])(
    "never sends the PostgreSQL check to %s, even though its parser dialect falls back to it",
    async (type) => {
      const app = harness(type);
      app.maybeCheckEndpoint();
      await settle();
      expect(query).not.toHaveBeenCalled();
      expect(dbLink(app.dbCheck())).toBe("none");
    },
  );

  it("re-reads the connection first, so a switch not yet seen never gets the old engine's probe", async () => {
    const app = harness();
    app.onConnectionSwitch = vi.fn();
    connection.mockResolvedValue(info("oracle", false, 2));
    app.maybeCheckEndpoint();
    await settle();
    expect(app.onConnectionSwitch).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
    expect(app.checkInFlight).toBe(false);
  });

  it.each([
    ["the tab is demoted", (app: ReturnType<typeof harness>) => app.activeGen++],
    ["the view is hidden", () => vi.stubGlobal("window", { innerHeight: 0 })],
    [
      "the tab is unpaired",
      (app: ReturnType<typeof harness>) => Object.assign(app, { paired: false }),
    ],
  ])("drops the check when %s while the connection is re-read", async (_, change) => {
    const app = harness();
    const refresh = deferred<ReturnType<typeof info>>();
    connection.mockReturnValueOnce(refresh.promise);
    app.maybeCheckEndpoint();
    change(app);
    refresh.resolve(info());
    await settle();
    expect(query).not.toHaveBeenCalled();
    expect(app.checkInFlight).toBe(false);
  });

  it("drops a result from before a switch and checks the new connection once the old call settles", async () => {
    const app = harness();
    const old = deferred<ReturnType<typeof row>>();
    query.mockReturnValueOnce(old.promise);
    app.maybeCheckEndpoint();
    await settle();
    app.connGeneration++;
    app.resetCheck();
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledOnce();
    old.resolve(row(true));
    await settle();
    expect(app.endpointRO).toBeNull();
    expect(app.checkedAt).toBe(0);
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("checks again on the next tick after a schema change discards a check", async () => {
    const app = harness();
    const pending = deferred<ReturnType<typeof row>>();
    query.mockReturnValueOnce(pending.promise);
    app.maybeCheckEndpoint();
    await settle();
    app.connGeneration++;
    pending.resolve(row(false));
    await settle();
    app.maybeCheckEndpoint();
    await settle();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("counts failures in a row, keeps the last verdict, and resets on the next pass", async () => {
    const app = harness();
    await app.checkEndpoint();
    expect(app.endpointRO).toEqual({ replica: false, sessionReadOnly: false });
    query.mockResolvedValue({ results: [], error: "permission denied for function" });
    for (const expected of ["failed", "failed", "failing"]) {
      await app.checkEndpoint();
      expect(dbLink(app.dbCheck())).toBe(expected);
    }
    expect(app.checkFailures).toBe(3);
    expect(app.checkError).toBe("permission denied for function");
    expect(app.endpointRO).toEqual({ replica: false, sessionReadOnly: false });
    query.mockResolvedValue(row(false));
    await app.checkEndpoint();
    expect(app.checkFailures).toBe(0);
    expect(app.checkError).toBeNull();
  });

  // A host outside the page answers a failed probe as an error, not as an outcome.
  it("counts a probe the host rejects as a failed check", async () => {
    const app = harness();
    const probe = vi
      .spyOn(host.connection, "probeReadOnly")
      .mockRejectedValue(new Error("connection reset"));
    try {
      await app.checkEndpoint();
    } finally {
      probe.mockRestore();
    }
    expect(app.checkFailures).toBe(1);
    expect(app.checkError).toBe("connection reset");
    expect(app.checkInFlight).toBe(false);
  });

  it("shows a check that never worked as failing too", async () => {
    const app = harness("mariadb");
    query.mockResolvedValue({ results: [], error: "Access denied" });
    for (let i = 0; i < 3; i++) await app.checkEndpoint();
    expect(dbLink(app.dbCheck())).toBe("failing");
    expect(app.endpointRO).toBeNull();
  });

  it("moves the card gates only when a failover flips the replica flag", async () => {
    const app = harness();
    await app.checkEndpoint();
    expect(app.renderQueue).not.toHaveBeenCalled();
    query.mockResolvedValue(row(true));
    await app.checkEndpoint();
    expect(app.connectionReadOnly()).toBe(true);
    expect(app.renderQueue).toHaveBeenCalledOnce();
    await app.checkEndpoint();
    expect(app.renderQueue).toHaveBeenCalledOnce();
  });
});

describe("Beekeeper read-only switch", () => {
  it("redraws the layers, the gates and the agent snapshot when it flips on the same connection", async () => {
    const app = harness();
    connection.mockResolvedValue(info("postgresql", true));
    expect(await app.checkConnection()).toBe(true);
    expect(app.conn.readOnly).toBe(true);
    expect(app.renderConnLabel).toHaveBeenCalledOnce();
    expect(app.renderQueue).toHaveBeenCalledOnce();
    expect(app.reportConnection).toHaveBeenCalledOnce();
    expect(await app.checkConnection()).toBe(true);
    expect(app.renderConnLabel).toHaveBeenCalledOnce();
  });
});

describe("check lifecycle", () => {
  it("drops a pending check when the tab loses ownership or re-pairs", async () => {
    const app = harness();
    const pending = deferred<ReturnType<typeof row>>();
    query.mockReturnValueOnce(pending.promise);
    app.maybeCheckEndpoint();
    await settle();
    app.activeGen++;
    pending.resolve(row(true));
    await settle();
    expect(app.checkInFlight).toBe(false);
    expect(app.endpointRO).toBeNull();
    expect(app.checkedAt).toBe(0);
  });

  it("disarms the Gatekeeper layer, forgets the endpoint and checks the new connection on a switch", async () => {
    const app = harness();
    query.mockResolvedValue(row(true));
    await app.checkEndpoint();
    app.mode = "write";
    Object.assign(app, {
      resetAuto: vi.fn(),
      denyDrafts: new Map(),
      confirmModal: { cancel: vi.fn() },
      annotator: { clearCache: vi.fn() },
      history: [],
      activityView: { reset: vi.fn(), open: vi.fn() },
      detailView: { close: vi.fn() },
      settingsView: { close: vi.fn() },
      exportDialog: { close: vi.fn() },
      tab: "queue",
      selection: { queue: { kind: "hist", id: "req_old" }, audit: { kind: "audit", id: "req_a" } },
      renderModeSurfaces: vi.fn(),
      renderHistory: vi.fn(),
      renderRoster: vi.fn(),
      reloadSettings: vi.fn(async () => {}),
      reportSchema: vi.fn(async () => {}),
      maybeShowDbNotice: vi.fn(async () => {}),
    });
    query.mockClear();
    app.onConnectionSwitch();
    // Nothing the old connection had open stays on screen.
    expect(app.selection).toEqual({ queue: null, audit: null });
    expect(app.detailView.close).toHaveBeenCalled();
    expect(app.activityView.reset).toHaveBeenCalled();
    expect(app.mode).toBe("read");
    expect(app.endpointRO).toBeNull();
    expect(app.layerRows()).toMatch(/Gatekeeper<\/span><span class="ro-state ok">/);
    expect(app.layerRows()).toMatch(/Endpoint<\/span><span class="ro-state mut">/);
    await settle();
    expect(query).toHaveBeenCalledOnce();
  });
});

describe("server link", () => {
  it("dates the last answer on a 2xx only, though an error status still reads connected", async () => {
    const T = 1_800_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(T);
    try {
      vi.stubGlobal("window", { innerHeight: 800, setTimeout: vi.fn() });
      const app = harness();
      const pending = vi.fn().mockResolvedValue({ status: 204, ok: true, headers: new Headers() });
      Object.assign(app, {
        broker: { pending },
        setServerHeader: vi.fn(),
        settingsStore: { get: () => ({ autoDenyHeavy: false }), loadedForConnection: () => true },
        connectionState: "connecting",
        brokerAnsweredAt: 0,
        pollFailures: 0,
      });
      await app.poll();
      expect(app.connectionState).toBe("connected");
      expect(app.brokerAnsweredAt).toBe(T);
      now.mockReturnValue(T + 6_000);
      pending.mockResolvedValue({ status: 500, ok: false, headers: new Headers() });
      await app.poll();
      expect(app.connectionState).toBe("connected");
      expect(app.brokerAnsweredAt).toBe(T);
    } finally {
      now.mockRestore();
    }
  });
});

describe("status popovers", () => {
  it("hides the open server popover once, and leaves Escape alone over the database one", () => {
    const app = harness();
    const attrs = new Set<string>();
    const link = {
      hasAttribute: (name: string) => attrs.has(name),
      toggleAttribute: (name: string) => attrs.add(name),
      querySelector: () => ({}),
    };
    let dbHovered = true;
    app.root = {
      querySelector: (s: string) => (s === "#agentLink" ? link : dbHovered ? {} : null),
    };
    expect(app.dismissAgentPop()).toBe(false);
    dbHovered = false;
    expect(app.dismissAgentPop()).toBe(true);
    expect(attrs.has("data-dismissed")).toBe(true);
    // Already hidden: this Escape goes on to whatever overlay is open.
    expect(app.dismissAgentPop()).toBe(false);
  });

  it("hides an open legend entry's names once, then lets Escape go on", () => {
    const app = harness();
    const attrs = new Set<string>();
    const slot = { toggleAttribute: (name: string) => attrs.add(name) && true };
    let selector = "";
    app.root = {
      querySelector: (s: string) => {
        selector = s;
        return attrs.size ? null : slot;
      },
    };
    expect(app.dismissLegendPop()).toBe(true);
    expect(attrs.has("data-dismissed")).toBe(true);
    expect(selector).toBe(".lg-slot:is(:hover, :focus-within):not([data-dismissed])");
    expect(app.dismissLegendPop()).toBe(false);
  });

  it("rearms the hidden server popover only when its glyph is entered from outside", () => {
    const app = harness();
    app.root = { querySelector: () => null };
    const link = { removeAttribute: vi.fn() };
    const inner = { closest: () => glyph };
    const glyph = {
      contains: (node: unknown) => node === inner,
      closest: () => link,
      matches: () => false,
    };
    app.enterPopGlyph({ target: inner, relatedTarget: inner });
    expect(link.removeAttribute).not.toHaveBeenCalled();
    app.enterPopGlyph({ target: inner, relatedTarget: null });
    expect(link.removeAttribute).toHaveBeenCalledWith("data-dismissed");
  });

  it("hangs the server popover under its glyph, slid only as far as the header requires", () => {
    const app = harness();
    const rect = (left: number, right: number) => ({
      getBoundingClientRect: () => ({ left, right }),
    });
    const vars = new Map<string, string>();
    const pop = {
      offsetWidth: 200,
      style: { setProperty: (k: string, v: string) => vars.set(k, v) },
    };
    const parts: Record<string, unknown> = {
      "#agentLink": rect(296, 324),
      ".ag-ico": rect(296, 324),
      "#agentPop": pop,
      ".bar": rect(0, 600),
    };
    app.root = { querySelector: (s: string) => parts[s] ?? null };
    // Room on the right: the popover starts just left of the glyph, its pointer at rest.
    app.placeAgentPop();
    expect(vars.get("--pop-x")).toBe("-3.5px");
    expect(vars.get("--pointer-x")).toBe("12px");
    // Near the right edge (a long name, or a narrow tab): it slides left, the pointer stays on
    // the glyph's middle.
    parts["#agentLink"] = rect(540, 568);
    parts[".ag-ico"] = rect(540, 568);
    app.placeAgentPop();
    expect(vars.get("--pop-x")).toBe("-152px");
    expect(vars.get("--pointer-x")).toBe("160.5px");
  });
});

type Fake = ReturnType<typeof fakeEl>;

// Just enough of an element for renderConnLabel: counted innerHTML writes, attributes, and
// children recreated on every write the way a real innerHTML replacement does.
function fakeEl(makeChildren?: (el: Fake) => Record<string, Fake>) {
  const el = {
    writes: 0,
    html: "",
    textContent: "",
    dataset: {} as Record<string, string>,
    attrs: {} as Record<string, string>,
    children: {} as Record<string, Fake>,
    helps: [] as { focus: ReturnType<typeof vi.fn> }[],
    get innerHTML() {
      return el.html;
    },
    set innerHTML(value: string) {
      el.writes++;
      el.html = value;
      el.helps = (value.match(/class="ro-help"/g) ?? []).map(() => ({ focus: vi.fn() }));
      el.children = makeChildren?.(el) ?? {};
    },
    setAttribute: (name: string, value: string) => {
      el.attrs[name] = value;
    },
    querySelector: (selector: string): Fake | null => el.children[selector] ?? null,
    querySelectorAll: (selector: string) => (selector === ".ro-help" ? el.helps : []),
  };
  return el;
}

function fakeHeader() {
  const conn = fakeEl(() => ({
    ".chip-db": fakeEl(),
    ".db-slot": fakeEl(),
    ".ro-layers": fakeEl(),
  }));
  const age = fakeEl();
  const next = fakeEl();
  const root = {
    querySelector: (s: string) =>
      s === "#conn"
        ? conn
        : s === "#conn .db-age" && conn.children[".db-slot"]?.html.includes("db-age")
          ? age
          : s === "#conn .db-next" && conn.children[".db-slot"]?.html.includes("db-next")
            ? next
            : null,
  };
  const part = (s: string) => conn.children[s] as Fake;
  return { conn, root, age, next, part };
}

function liveHeader(app: ReturnType<typeof harness>) {
  const dom = fakeHeader();
  delete app.renderConnLabel;
  app.root = dom.root;
  return dom;
}

describe("header chip rendering", () => {
  it("rebuilds only the popover part that changed, never the database glyph", async () => {
    const app = harness();
    const dom = liveHeader(app);
    app.renderConnLabel();
    expect(dom.conn.writes).toBe(1);
    expect(dom.conn.dataset.link).toBe("pending");
    expect(dom.conn.html).toContain('tabindex="0"');
    expect(dom.part(".chip-db").attrs["aria-label"]).toBe("Database check pending");
    const slot = dom.part(".db-slot");
    const layers = dom.part(".ro-layers");
    await app.checkEndpoint();
    await app.checkEndpoint();
    expect(slot.writes).toBe(1);
    expect(slot.html).toContain("Last check passed");
    // unknown -> writable once, then unchanged
    expect(layers.writes).toBe(2);
    query.mockResolvedValue({ results: [], error: "Connection terminated unexpectedly" });
    for (let i = 0; i < 4; i++) await app.checkEndpoint();
    expect(dom.conn.dataset.link).toBe("failing");
    expect(slot.html).toContain("4 checks failed in a row");
    expect(dom.part(".chip-db").attrs["aria-label"]).toBe("4 database checks failed in a row");
    // failed (1st), same failed (2nd, no write), 3 in a row, 4 in a row
    expect(slot.writes).toBe(4);
    expect(layers.writes).toBe(2);
    expect(dom.conn.writes).toBe(1);
  });

  it("fills both popover parts again when the header is rebuilt", async () => {
    const app = harness();
    liveHeader(app);
    await app.checkEndpoint();
    const rebuilt = liveHeader(app);
    app.renderConnLabel();
    expect(rebuilt.part(".db-slot").html).toContain("Last check passed");
    expect(rebuilt.part(".ro-layers").html).toContain("Read-only layers");
  });

  it("writes the age and the countdown into the popover", async () => {
    const app = harness();
    const dom = liveHeader(app);
    await app.checkEndpoint();
    expect(dom.age.textContent).toBe("0s ago");
    expect(dom.next.textContent).toBe("Checking again in 15s.");
  });

  it("puts the keyboard focus back on the same help control when the layers change", () => {
    const app = harness();
    const dom = liveHeader(app);
    app.renderConnLabel();
    const layers = dom.part(".ro-layers");
    vi.stubGlobal("document", { visibilityState: "visible", activeElement: layers.helps[1] });
    app.mode = "write";
    app.renderConnLabel();
    expect(layers.writes).toBe(2);
    expect(layers.helps[1].focus).toHaveBeenCalledOnce();
    expect(layers.helps[0].focus).not.toHaveBeenCalled();
  });
});

describe("read-only layers popover", () => {
  it("flips the Gatekeeper layer to writable when a mode is armed and back when disarmed", () => {
    const app = harness();
    const gatekeeperRow = () => app.layerRows().match(/Gatekeeper<\/span>.*?<\/div>/)?.[0] ?? "";
    expect(gatekeeperRow()).toContain("read-only");
    app.mode = "write";
    expect(gatekeeperRow()).toContain("writable");
    app.mode = "destructive";
    expect(gatekeeperRow()).toContain("writable");
    app.mode = "read";
    expect(gatekeeperRow()).toContain("read-only");
  });
});

describe("server version for Stop", () => {
  const passing = (version: string) => ({
    results: [{ fields: [], rows: [{ replica: false, session_read_only: false, version }] }],
  });

  it("keeps the version of a passing check through a failed one and forgets it on a reset", async () => {
    const app = harness();
    app.serverVersion = null;
    query.mockResolvedValueOnce(passing("PostgreSQL 16.2 on x86_64"));
    await app.checkEndpoint();
    expect(app.serverVersion).toBe("PostgreSQL 16.2 on x86_64");
    query.mockResolvedValueOnce({ results: [], error: "connection reset" });
    await app.checkEndpoint();
    expect(app.serverVersion).toBe("PostgreSQL 16.2 on x86_64");
    app.resetCheck();
    expect(app.serverVersion).toBeNull();
  });

  it("takes no version from a check a schema change discarded", async () => {
    const app = harness();
    app.serverVersion = null;
    const pending = deferred<ReturnType<typeof passing>>();
    query.mockReturnValueOnce(pending.promise);
    app.maybeCheckEndpoint();
    await settle();
    app.connGeneration++;
    pending.resolve(passing("PostgreSQL 16.2 on x86_64"));
    await settle();
    expect(app.serverVersion).toBeNull();
  });
});

describe("narrow Back and audit rows", () => {
  it("returns to the row left when it is on screen, else to the open tab", () => {
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const app = harness();
    const tab = { focus: vi.fn() };
    const row = { offsetParent: {} as unknown, focus: vi.fn() };
    let held: typeof row | null = row;
    const asked: string[] = [];
    app.root = {
      querySelector: (s: string) => {
        asked.push(s);
        if (s === "#inbox") return { setAttribute: vi.fn() };
        if (s === '[data-tab][aria-selected="true"]') return tab;
        return s === '#listAudit [data-row="q1"]' ? held : null;
      },
    };
    app.tab = "audit";
    app.selection = { audit: { kind: "audit", id: "q1" } };
    app.showList();
    expect(row.focus).toHaveBeenCalledTimes(1);
    // Folded inside a closed day: in the DOM, with no box.
    row.offsetParent = null;
    app.showList();
    // Gone after a reload, or pruned from Recently resolved.
    held = null;
    app.showList();
    expect(row.focus).toHaveBeenCalledTimes(1);
    expect(tab.focus).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("opens kept rows under the connection that asked, and drops them after a switch", async () => {
    const app = harness();
    const held = { fields: [{ name: "a" }], rows: [{ a: 1 }], rowCount: 1, truncated: false };
    let release: (sealed: string) => void = () => {};
    const read = vi.fn(
      (_id: string, _scope: string) =>
        new Promise<string | null>((resolve) => {
          release = resolve;
        }),
    );
    app.broker = { resultArchive: read };
    app.archive = { open: vi.fn(async () => held) };
    const first = app.loadRows("q1");
    release("sealed");
    await expect(first).resolves.toBe(held);
    expect(read.mock.calls[0][1]).toBe(app.connScopeKey());
    expect(app.archive.open).toHaveBeenCalledWith("sealed", "q1");
    const late = app.loadRows("q1");
    app.connGeneration++;
    release("sealed");
    await expect(late).rejects.toThrow("Connection changed");
    app.broker = { resultArchive: async () => null };
    await expect(app.loadRows("q1")).rejects.toThrow("No kept rows");
  });
});
