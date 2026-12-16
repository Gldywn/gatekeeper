import { afterEach, expect, it, vi } from "vitest";

vi.mock("@beekeeperstudio/plugin", () => ({
  openExternal: vi.fn(async () => {}),
  appStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
  getConnectionInfo: vi.fn(async () => {
    throw new Error("offline");
  }),
}));
vi.mock("./anim", () => ({ reveal: vi.fn() }));

import { appStorage, openExternal } from "@beekeeperstudio/plugin";
import { Gatekeeper, openMacShowcase } from "./app";
import type { SettingsView } from "./views/settings";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// Keep the real shell markup and every root click listener across redraws.
function render(plugin: boolean) {
  const panel = {
    hidden: true,
    innerHTML: "",
    contains: () => false,
    querySelector: () => null,
    addEventListener: vi.fn(),
    children: [],
  };
  vi.stubGlobal("document", { addEventListener: vi.fn() });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
    },
  );
  const clicks: ((event: Partial<MouseEvent>) => void)[] = [];
  const root = {
    innerHTML: "",
    querySelector: () => panel,
    querySelectorAll: () => [],
    addEventListener(type: string, handler: (event: Partial<MouseEvent>) => void) {
      if (type === "click") clicks.push(handler);
    },
  };
  const element = root as unknown as HTMLElement;
  const app = plugin ? new Gatekeeper(element, openMacShowcase) : new Gatekeeper(element);
  Object.assign(app, {
    resetInbox: vi.fn(),
    releaseShell: vi.fn(),
    renderConnLabel: vi.fn(),
    renderArmed: vi.fn(),
    renderVersion: vi.fn(),
    applyTab: vi.fn(),
    renderQueue: vi.fn(),
    renderRoster: vi.fn(),
    renderSelection: vi.fn(),
    setConnectionState: vi.fn(),
  });
  const shell = app as unknown as { renderShell(): void; settingsView: SettingsView };
  shell.renderShell();
  shell.settingsView.open();
  const click = (isTrusted: boolean) => {
    const target = { closest: (selector: string) => selector === ".mac-showcase" };
    for (const listener of clicks)
      listener({ isTrusted, target: target as unknown as HTMLElement });
  };
  return { app, root, panel, settings: shell.settingsView, click };
}

it("adds only the Mac button to each plugin surface and neither to the demo", () => {
  const demo = render(false);
  const plugin = render(true);
  const button = /<button class="mac-showcase".*?<\/button>/s;
  for (const part of ["root", "panel"] as const) {
    expect(demo[part].innerHTML).not.toContain("Gatekeeper for Mac");
    expect(plugin[part].innerHTML).toContain("<span>Gatekeeper for Mac</span>");
    expect(plugin[part].innerHTML).toContain(">Coming soon</span>");
    expect(plugin[part].innerHTML.replace(button, "")).toBe(demo[part].innerHTML);
  }
  expect(plugin.root.innerHTML).toMatch(/id="ctaCluster">\s*<button class="mac-showcase"/);
  expect(plugin.panel.innerHTML).toMatch(
    /id="versionSettings".*?<\/section>\s*<button class="mac-showcase".*?<\/button>\s*<section class="set-group danger-zone"/s,
  );
  demo.click(true);
  expect(openExternal).not.toHaveBeenCalled();
});

it("opens once on trusted activation even after returning from the evaluator", () => {
  const { click, settings, panel } = render(true);
  settings.openEvaluator();
  expect(panel.innerHTML).not.toContain("mac-showcase");
  settings.back();
  settings.refresh("");
  expect(panel.innerHTML.match(/class="mac-showcase"/g)).toHaveLength(1);
  click(false);
  expect(openExternal).not.toHaveBeenCalled();
  click(true);
  expect(openExternal).toHaveBeenCalledOnce();
  expect(openExternal).toHaveBeenCalledWith("https://www.trygatekeeper.dev");
});

function queue(plugin = true) {
  const { app, root } = render(plugin);
  const close = { addEventListener: vi.fn() };
  const button = { addEventListener: vi.fn(), disabled: false };
  const alert = { textContent: "" };
  const panel = {
    contains: () => false,
    remove: vi.fn(),
    innerHTML: "",
    querySelector: (selector: string) =>
      selector === ".detail-close" ? close : selector === ".dbn-go" ? button : alert,
  };
  vi.stubGlobal("document", { createElement: () => panel, hidden: false });
  vi.stubGlobal("window", { setTimeout: vi.fn() });
  const detail = { parentElement: { offsetParent: {} }, before: vi.fn() };
  const pair = { addEventListener: vi.fn() };
  const input = { addEventListener: vi.fn(), focus: vi.fn(), value: "000000" };
  Object.assign(root, {
    querySelector: (selector: string) => {
      if (selector === "#paneEmpty") return detail;
      if (selector === "#code") return input;
      if (selector === "#pair-btn" || selector === "#pair-page") return pair;
      return null;
    },
  });
  const broker = {
    exchange: vi.fn(async () => ({ ok: true })),
    paired: vi.fn(async () => false),
    pending: vi.fn(async () => ({ status: 204, generation: 1 })),
    inflight: vi.fn(async () => []),
  };
  const instance = Object.assign(app as object, {
    broker,
    paired: true,
    polling: true,
    restoredQueue: false,
    attachedGeneration: 1,
    tab: "queue",
    selection: { queue: null as string | null },
    cards: [] as object[],
    checkLatestRelease: vi.fn(),
    renderUnpaired: vi.fn(),
    setServerHeader: vi.fn(),
    waitsForHuman: () => false,
    renderSelectedCard: vi.fn(),
    settingsStore: { load: vi.fn() },
    resetAuto: vi.fn(),
    resetCheck: vi.fn(),
    renderShell: vi.fn(),
    maybeCheckEndpoint: vi.fn(),
    startQueue: vi.fn(),
    releaseAuthority: vi.fn(),
    reportSchema: vi.fn(),
    reportConnection: vi.fn(),
  }) as unknown as {
    activate(): Promise<void>;
    renderPairing(): void;
    attach(lease: number): void;
    poll(): Promise<void>;
    loadInflight(): Promise<void>;
    paintSelection(): void;
    cards: object[];
    tab: string;
    selection: { queue: string | null };
    renderUnpaired: ReturnType<typeof vi.fn>;
  };
  async function poll() {
    await instance.poll();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return {
    instance,
    broker,
    panel,
    detail,
    alert,
    poll,
    close: () => close.addEventListener.mock.calls[0][1](),
    pair: () => {
      broker.paired.mockResolvedValue(true);
      instance.renderPairing();
      pair.addEventListener.mock.calls[0][1]();
      return new Promise((resolve) => setTimeout(resolve, 0));
    },
    click: (isTrusted: boolean) => button.addEventListener.mock.calls[0][1]({ isTrusted }),
  };
}

it("waits for recovery, an empty Queue, and no open review before consuming the invitation", async () => {
  const { instance, poll, panel, detail, close } = queue();
  await poll();
  await instance.loadInflight();
  instance.cards.push({ state: "ready" });
  await poll();
  instance.cards = [];
  instance.tab = "audit";
  await poll();
  instance.tab = "queue";
  instance.selection.queue = "recent";
  await poll();
  expect(appStorage.setItem).not.toHaveBeenCalled();
  instance.selection.queue = null;
  await poll();
  expect(detail.before).toHaveBeenCalledWith(panel);
  expect(panel.innerHTML).toContain("Tell us what you use");
  expect(appStorage.setItem).toHaveBeenCalledWith("gatekeeper.macSurvey", true);
  close();
  await poll();
  expect(panel.remove).toHaveBeenCalledOnce();
  expect(detail.before).toHaveBeenCalledOnce();
  vi.mocked(appStorage.getItem).mockResolvedValueOnce(true);
  const restart = queue();
  await restart.instance.loadInflight();
  await restart.poll();
  expect(restart.detail.before).not.toHaveBeenCalled();
});

it.each([false, true])(
  "suppresses new installations through pairing and restart (first write fails: %s)",
  async (fail) => {
    const saved = new Map<string, unknown>();
    vi.mocked(appStorage.getItem).mockImplementation(async (key) => saved.get(key) ?? null);
    vi.mocked(appStorage.setItem).mockImplementation(async (key, value) => {
      saved.set(key, value);
    });
    if (fail) vi.mocked(appStorage.setItem).mockRejectedValueOnce(new Error("offline"));
    const { instance, poll, detail, pair } = queue();
    await instance.activate();
    expect(appStorage.setItem).toHaveBeenCalledBefore(instance.renderUnpaired);
    await pair();
    expect(saved.get("gatekeeper.macSurvey")).toBe(true);
    await instance.loadInflight();
    await poll();
    expect(detail.before).not.toHaveBeenCalled();
    const restart = queue();
    await restart.instance.loadInflight();
    await restart.poll();
    expect(restart.detail.before).not.toHaveBeenCalled();
    vi.mocked(appStorage.getItem).mockReset();
    vi.mocked(appStorage.setItem).mockReset();
  },
);

it("removes a stale invitation on a new lease", async () => {
  const { instance, poll, panel, click } = queue();
  await instance.loadInflight();
  await poll();
  instance.attach(2);
  expect(panel.remove).toHaveBeenCalledOnce();
  await click(true);
  expect(openExternal).not.toHaveBeenCalled();
});

it("the app and landing demo omit the showcase capability and never touch survey storage", async () => {
  const { instance, poll, detail } = queue(false);
  await instance.loadInflight();
  await poll();
  await instance.activate();
  expect(appStorage.getItem).not.toHaveBeenCalled();
  expect(appStorage.setItem).not.toHaveBeenCalled();
  expect(detail.before).not.toHaveBeenCalled();
});

it("a request arriving during the storage write wins and polling never waits", async () => {
  const { instance, poll, detail } = queue();
  let resolve!: () => void;
  vi.mocked(appStorage.setItem).mockImplementationOnce(
    () =>
      new Promise<void>((r) => {
        resolve = r;
      }),
  );
  await instance.loadInflight();
  await poll();
  await poll();
  expect(appStorage.setItem).toHaveBeenCalledOnce();
  instance.cards.push({ state: "ready" });
  resolve();
  await poll();
  expect(detail.before).not.toHaveBeenCalled();
});

it("a failed suppression write keeps the invitation out of the Queue", async () => {
  const { instance, poll, detail } = queue();
  vi.mocked(appStorage.setItem).mockRejectedValueOnce(new Error("offline"));
  await instance.loadInflight();
  await poll();
  expect(detail.before).not.toHaveBeenCalled();
});

it.each(["pending", "audit"])("removes the visible invitation on %s", async (state) => {
  const { instance, poll, panel, click } = queue();
  await instance.loadInflight();
  await poll();
  if (state === "pending") instance.cards.push({ state: "ready" });
  else instance.tab = "audit";
  instance.paintSelection();
  expect(panel.remove).toHaveBeenCalledOnce();
  await click(true);
  expect(openExternal).not.toHaveBeenCalled();
});

it("opens only the fixed survey destination on a trusted click and allows retry", async () => {
  const { instance, poll, click, alert, panel } = queue();
  await instance.loadInflight();
  await poll();
  await click(false);
  expect(openExternal).not.toHaveBeenCalled();
  vi.mocked(openExternal).mockRejectedValueOnce(new Error("offline"));
  await click(true);
  expect(alert.textContent).toBe("Couldn’t open the survey. Try again.");
  expect(panel.remove).not.toHaveBeenCalled();
  await click(true);
  expect(openExternal).toHaveBeenCalledTimes(2);
  expect(openExternal).toHaveBeenLastCalledWith("https://www.trygatekeeper.dev/#survey");
  expect(panel.remove).toHaveBeenCalledOnce();
});
