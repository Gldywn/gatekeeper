import type { SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  browserCommand,
  launcherEnv,
  onDesktop,
  openInBrowser,
  ownerOnly,
  pairingMessage,
  pairingUrl,
} from "./pairing.js";
import { type PairingLimits, RequestStore } from "./store.js";

const TTL = 5 * 60_000;
const IDLE = 2 * 60_000;
const LIMITS: PairingLimits = { maxAttempts: 5, burst: 5, refillMs: 60_000 };

function fresh(): { store: RequestStore; tick: (ms: number) => void } {
  let clock = 1_000_000;
  const store = new RequestStore({ now: () => clock });
  return {
    store,
    tick: (ms) => {
      clock += ms;
    },
  };
}

function issue(store: RequestStore): string {
  const code = store.issuePairingCode(TTL, IDLE);
  if (!code) {
    throw new Error("expected a code");
  }
  return code.code;
}

describe("issuing a code", () => {
  it("mints six digits, leading zeros kept", () => {
    const { store } = fresh();
    const wide = { ...LIMITS, burst: 1_000 };
    for (let i = 0; i < 300; i++) {
      // idle 0 keeps minting past the pairing each redeem records.
      const code = store.issuePairingCode(TTL, 0)?.code;
      expect(code).toMatch(/^\d{6}$/);
      store.redeemPairingCode(code ?? "", wide);
    }
  });

  it("reuses the live one, so a half-typed code never moves under the human", () => {
    const { store, tick } = fresh();
    const first = issue(store);
    tick(60_000);
    expect(issue(store)).toBe(first);
  });

  it("mints a new one once the old expired", () => {
    const { store, tick } = fresh();
    const first = issue(store);
    tick(TTL + 1);
    const second = issue(store);
    expect(second).not.toBe(first);
    expect(store.redeemPairingCode(first, LIMITS)).toEqual({ ok: false, reason: "invalid" });
  });

  it("hands out nothing while a plugin is still authenticating", () => {
    const { store, tick } = fresh();
    store.markPaired();
    expect(store.issuePairingCode(TTL, IDLE)).toBeNull();
    tick(IDLE + 1);
    expect(store.issuePairingCode(TTL, IDLE)).not.toBeNull();
  });
});

describe("redeeming a code", () => {
  it("works once, then the code is gone", () => {
    const { store } = fresh();
    const code = issue(store);
    expect(store.redeemPairingCode(code, LIMITS)).toEqual({ ok: true });
    expect(store.redeemPairingCode(code, LIMITS)).toEqual({ ok: false, reason: "expired" });
  });

  it("records the pairing, which is what stops the tools asking for a code", () => {
    const { store } = fresh();
    expect(store.pairedAt()).toBeNull();
    store.redeemPairingCode(issue(store), LIMITS);
    expect(store.pairedAt()).not.toBeNull();
  });

  it("burns the code after the attempt cap, so a guesser never gets a sixth try", () => {
    const { store } = fresh();
    // A wide budget, to watch the attempt cap on its own.
    const wide = { ...LIMITS, burst: 50 };
    const code = issue(store);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < wide.maxAttempts; i++) {
      expect(store.redeemPairingCode(wrong, wide)).toEqual({ ok: false, reason: "invalid" });
    }
    expect(store.redeemPairingCode(code, wide)).toEqual({ ok: false, reason: "expired" });
  });

  it("reports expiry rather than a wrong code once nothing is live", () => {
    const { store } = fresh();
    expect(store.redeemPairingCode("123456", LIMITS)).toEqual({ ok: false, reason: "expired" });
  });
});

describe("the guess budget", () => {
  it("paces guesses once the burst is spent", () => {
    const { store } = fresh();
    const code = issue(store);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < LIMITS.burst; i++) {
      store.redeemPairingCode(wrong, LIMITS);
    }
    const blocked = store.redeemPairingCode(wrong, LIMITS);
    expect(blocked.ok).toBe(false);
    expect(blocked).toMatchObject({ reason: "throttled" });
  });

  it("refills over time and never past the burst", () => {
    const { store, tick } = fresh();
    const code = issue(store);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < LIMITS.burst + 3; i++) {
      store.redeemPairingCode(wrong, LIMITS);
    }
    tick(LIMITS.refillMs * 50);
    for (let i = 0; i < LIMITS.burst; i++) {
      expect(store.redeemPairingCode(wrong, LIMITS)).not.toMatchObject({ reason: "throttled" });
    }
    expect(store.redeemPairingCode(wrong, LIMITS)).toMatchObject({ reason: "throttled" });
  });

  // The deliberate trade-off: a page draining the budget also locks the human out for a
  // while. Confidentiality of the token beats availability of pairing.
  it("refuses even the right code when the budget is spent, and keeps it for later", () => {
    const { store, tick } = fresh();
    const narrow: PairingLimits = { ...LIMITS, burst: 2 };
    const code = issue(store);
    const wrong = code === "000000" ? "111111" : "000000";
    store.redeemPairingCode(wrong, narrow);
    store.redeemPairingCode(wrong, narrow);
    expect(store.redeemPairingCode(code, narrow)).toMatchObject({ reason: "throttled" });
    tick(narrow.refillMs);
    expect(store.redeemPairingCode(code, narrow)).toEqual({ ok: true });
  });
});

describe("the agent-facing notice", () => {
  it("sends the human to the page and where to type the code", () => {
    const text = pairingMessage();
    expect(text).toContain(pairingUrl());
    expect(text).toContain("Beekeeper Studio");
    expect(text).not.toMatch(/\d{6}/);
  });

  // An agent handed a description of the state greps the codebase for the cause and
  // retries in a loop instead of asking the human, so the wording has to forbid both.
  it("orders the agent to ask the human, and to neither investigate nor retry", () => {
    const text = pairingMessage();
    expect(text.startsWith("PAIRING REQUIRED.")).toBe(true);
    expect(text).toContain("ask the human");
    expect(text).toMatch(/do not investigate/i);
    expect(text).toMatch(/do not call this tool again/i);
    expect(text).not.toMatch(/retry this call/i);
  });

  it("keeps the agent off the page, so the code never reaches it", () => {
    expect(pairingMessage()).toMatch(/never open the page or fetch it yourself/i);
  });
});

describe("opening the pairing page", () => {
  const desktop = { SystemRoot: "C:\\Windows" };
  const ssh = { SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" };

  it("uses each platform's opener, by absolute path where the system fixes one", () => {
    const url = pairingUrl();
    expect(browserCommand(url, "darwin", desktop)).toEqual(["/usr/bin/open", [url]]);
    expect(browserCommand(url, "win32", desktop)).toEqual([
      "C:\\Windows\\System32\\rundll32.exe",
      ["url.dll,FileProtocolHandler", url],
    ]);
    expect(browserCommand(url, "linux", { DISPLAY: ":0" })).toEqual(["xdg-open", [url]]);
  });

  it("opens nothing over SSH on macOS and Windows, or without a display elsewhere", () => {
    expect(browserCommand(pairingUrl(), "darwin", ssh)).toBeNull();
    expect(browserCommand(pairingUrl(), "win32", ssh)).toBeNull();
    expect(browserCommand(pairingUrl(), "linux", {})).toBeNull();
    expect(onDesktop("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
  });

  it("opens nothing but this server's own pairing page", () => {
    for (const url of [
      "https://example.com/pair",
      "http://127.0.0.1:1/pair",
      `${pairingUrl()}?x=1`,
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(browserCommand(url, "darwin", desktop), url).toBeNull();
    }
  });

  it("passes the browser only an allow-list of desktop variables from the server", () => {
    const vars = {
      PATH: "/usr/bin",
      HOME: "/home/a",
      DISPLAY: ":0",
      XDG_RUNTIME_DIR: "/run/user/1000",
      KDE_SESSION_VERSION: "6",
      GATEKEEPER_TOKEN: "t",
      PROVIDER_API_KEY: "k",
      NODE_OPTIONS: "--require x",
    };
    expect(launcherEnv(vars)).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/a",
      DISPLAY: ":0",
      XDG_RUNTIME_DIR: "/run/user/1000",
      KDE_SESSION_VERSION: "6",
    });
  });

  it("launches detached with no stdio, since stdout is the MCP channel", () => {
    const calls: { command: string; args: string[]; options: SpawnOptions }[] = [];
    const launch = (command: string, args: string[], options: SpawnOptions) => {
      calls.push({ command, args, options });
      return { on: () => undefined, unref: () => undefined };
    };
    const vars = { HOME: "/Users/a", GATEKEEPER_TOKEN: "t" };
    expect(openInBrowser(pairingUrl(), { platform: "darwin", vars, launch })).toBe(true);
    expect(calls).toEqual([
      {
        command: "/usr/bin/open",
        args: [pairingUrl()],
        options: { stdio: "ignore", detached: true, windowsHide: true, env: { HOME: "/Users/a" } },
      },
    ]);
  });

  it("counts a failed launch as its one attempt, and reports none when it may not open", () => {
    let launched = 0;
    const launch = () => {
      launched++;
      throw new Error("spawn EACCES");
    };
    expect(openInBrowser(pairingUrl(), { platform: "darwin", vars: {}, launch })).toBe(true);
    expect(openInBrowser(pairingUrl(), { platform: "linux", vars: {}, launch })).toBe(false);
    expect(
      openInBrowser("https://example.com/pair", { platform: "darwin", vars: {}, launch }),
    ).toBe(false);
    expect(launched).toBe(1);
  });

  it("opens only from the process that owns the broker port", () => {
    const urls: string[] = [];
    const open = (url: string) => {
      urls.push(url);
      return true;
    };
    expect(ownerOnly(() => false, open)(pairingUrl())).toBe(false);
    expect(ownerOnly(() => true, open)(pairingUrl())).toBe(true);
    expect(urls).toEqual([pairingUrl()]);
  });
});
