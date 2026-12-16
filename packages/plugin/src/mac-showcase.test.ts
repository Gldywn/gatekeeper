import { afterEach, expect, it, vi } from "vitest";

vi.mock("@beekeeperstudio/plugin", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("./anim", () => ({ reveal: vi.fn() }));

import { openExternal } from "@beekeeperstudio/plugin";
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
  return { root, panel, settings: shell.settingsView, click };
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
