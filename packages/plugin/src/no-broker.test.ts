import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@beekeeperstudio/plugin", () => ({
  appStorage: { getItem: vi.fn(), setItem: vi.fn() },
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

import { openExternal } from "@beekeeperstudio/plugin";
import { Gatekeeper } from "./app";

// The real probe loop over a root that only knows which screen it holds, so what is checked is
// when the hint shows and that the screen is not rebuilt between probes.
function harness() {
  let html = "";
  let hint = { hidden: true };
  const state = { alive: false, mounts: 0, clicks: new Map<string, () => void>() };
  const root = {
    get innerHTML() {
      return html;
    },
    set innerHTML(value: string) {
      html = value;
      state.mounts++;
      hint = { hidden: value.includes('class="no-broker-hint" hidden') };
    },
    // Answers only what the markup holds, so a renamed id or class fails here as in the page.
    querySelector(selector: string) {
      const [kind, name] = [selector[0], selector.slice(1)];
      if (!html.includes(kind === "#" ? `id="${name}"` : `class="${name}"`)) return null;
      if (selector === ".no-broker-hint") return hint;
      return {
        addEventListener: (type: string, listener: () => void) => {
          if (type === "click") state.clicks.set(selector, listener);
        },
      };
    },
  };
  const app = Object.create(Gatekeeper.prototype);
  Object.assign(app, {
    root,
    activeGen: 0,
    noBrokerSince: 0,
    broker: { probe: async () => state.alive },
    releaseShell: vi.fn(),
    renderPairing: vi.fn(() => {
      app.stopProbe();
      root.innerHTML = "<div>pairing</div>";
    }),
  });
  return { app, state, hint: () => hint, screen: () => html };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the no-server screen", () => {
  it("shows the hint after 15 s with no server, on the screen it mounted first", async () => {
    const { app, state, hint } = harness();
    await app.renderUnpaired();
    expect(state.mounts).toBe(1);
    expect(hint().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    // "Check again" either side of the delay, so the boundary is checked off the probe cadence.
    await app.renderUnpaired();
    expect(hint().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await app.renderUnpaired();
    expect(hint().hidden).toBe(false);
    expect(state.mounts).toBe(1);
    state.clicks.get("#troubleshoot")?.();
    expect(openExternal).toHaveBeenCalledWith(
      "https://github.com/Gldywn/gatekeeper/blob/main/skills/install-gatekeeper/TROUBLESHOOTING.md",
    );
  });

  it("goes away once a server answers, and waits again from a fresh screen", async () => {
    const { app, state, hint, screen } = harness();
    await app.renderUnpaired();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(hint().hidden).toBe(false);
    state.alive = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(app.renderPairing).toHaveBeenCalledOnce();
    expect(screen()).not.toContain("no-broker");
    state.alive = false;
    await app.renderUnpaired();
    expect(hint().hidden).toBe(true);
  });
});
