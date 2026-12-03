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
  const state = { alive: false, mounts: 0, clicks: new Map<string, (() => void)[]>() };
  const root = {
    get innerHTML() {
      return html;
    },
    set innerHTML(value: string) {
      html = value;
      state.mounts++;
      state.clicks.clear();
      hint = { hidden: value.includes('class="no-broker-hint" hidden') };
    },
    // Answers only what the markup holds, so a renamed id or class fails here as in the page.
    // The leading space keeps a data-id or data-class from passing for the real attribute.
    querySelector(selector: string) {
      const [kind, name] = [selector[0], selector.slice(1)];
      if (!html.includes(kind === "#" ? ` id="${name}"` : ` class="${name}"`)) return null;
      if (selector === ".no-broker-hint") return hint;
      return {
        addEventListener: (type: string, listener: () => void) => {
          if (type === "click")
            state.clicks.set(selector, [...(state.clicks.get(selector) ?? []), listener]);
        },
      };
    },
  };
  // Every listener wired on the node, so one wired again on each probe would fire twice.
  const click = async (selector: string) => {
    for (const listener of state.clicks.get(selector) ?? []) listener();
    await vi.advanceTimersByTimeAsync(0);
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
  return { app, state, click, hint: () => hint, screen: () => html };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the no-server screen", () => {
  it("shows the hint after 15 s with no server, on the screen it mounted first", async () => {
    const { app, state, click, hint } = harness();
    await app.renderUnpaired();
    expect(state.mounts).toBe(1);
    expect(hint().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    // "Check again" either side of the delay, so the boundary is checked off the probe cadence.
    await click("#recheck");
    expect(hint().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    // The click moved the next probe to 17,999 ms, so nothing has checked again yet.
    expect(hint().hidden).toBe(true);
    await click("#recheck");
    expect(hint().hidden).toBe(false);
    expect(state.mounts).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    // Five probes later, each button still has the one listener its mount wired.
    expect(state.clicks.get("#recheck")).toHaveLength(1);
    expect(state.clicks.get("#troubleshoot")).toHaveLength(1);
    await click("#troubleshoot");
    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(
      "https://github.com/Gldywn/gatekeeper/blob/main/skills/install-gatekeeper/TROUBLESHOOTING.md",
    );
  });

  it("goes away once a server answers, and waits again from a fresh screen", async () => {
    const { app, state, click, hint, screen } = harness();
    await app.renderUnpaired();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(hint().hidden).toBe(false);
    // The next probe finds the server and moves on by itself.
    state.alive = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(app.renderPairing).toHaveBeenCalledOnce();
    expect(screen()).not.toContain("no-broker");
    state.alive = false;
    // Demoted to the real standby screen, then promoted again with no server.
    app.renderStandby();
    await app.renderUnpaired();
    expect(screen()).toContain(' id="no-broker"');
    expect(hint().hidden).toBe(true);
    // "Check again" between two probes asks the server itself.
    state.alive = true;
    await click("#recheck");
    expect(app.renderPairing).toHaveBeenCalledTimes(2);
  });
});
