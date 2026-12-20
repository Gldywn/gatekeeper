import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Card } from "../../ui/src/types";

vi.mock("@beekeeperstudio/plugin", () => ({
  getConnectionInfo: vi.fn(),
  runQuery: vi.fn(),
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
vi.mock("../../ui/src/render/controls", async (original) => ({
  ...(await original<typeof import("../../ui/src/render/controls")>()),
  patchAccessCue: vi.fn(),
}));

import { patchAccessCue } from "../../ui/src/render/controls";
import { Gatekeeper } from "./app";

const WRITE = "UPDATE invoices SET status = 'void' WHERE id = 1";
const DELETE = "DELETE FROM invoices WHERE id = 1";

function card(id: string, sql: string, over: Partial<Card> = {}): Card {
  return {
    id,
    sql,
    state: "ready",
    leaseId: `lease_${id}`,
    leaseExpiresAt: Date.now() + 60_000,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    sessionId: "session",
    session: null,
    ...over,
  };
}

// The real app methods over plain state, without a browser.
function harness(cards: Card[], mode = "read", readOnly = false) {
  const app = Object.create(Gatekeeper.prototype);
  Object.assign(app, {
    cards,
    mode,
    databaseType: "postgresql",
    connectionName: "test",
    conn: { databaseType: "postgresql", readOnly },
    endpointRO: undefined,
    autoEnabled: false,
    autoGeneration: 1,
    autoDeferred: new Set<string>(),
    settingsStore: { get: () => ({ autoDenyHeavy: false }), loadedForConnection: () => true },
  });
  return app as { accessNeeds(): { write: number; destructive: number }; mode: string };
}

describe("accessNeeds", () => {
  it("counts the requests a higher mode would let a human approve", () => {
    const app = harness([card("a", WRITE), card("b", DELETE), card("c", "SELECT 1")]);
    expect(app.accessNeeds()).toEqual({ write: 1, destructive: 1 });
  });

  it("clears once the needed mode is armed", () => {
    const app = harness([card("a", WRITE), card("b", DELETE)]);
    app.mode = "write";
    expect(app.accessNeeds()).toEqual({ write: 0, destructive: 1 });
    app.mode = "destructive";
    expect(app.accessNeeds()).toEqual({ write: 0, destructive: 0 });
  });

  it("drops a request once it no longer waits for a human", () => {
    const past = Date.now() - 1;
    const cards = [
      card("approving", WRITE, { state: "approving" }),
      card("rejecting", WRITE, { state: "rejecting" }),
      card("expired", WRITE, { expiresAt: past }),
      card("lease", WRITE, { leaseExpiresAt: past }),
      card("lost", WRITE, { authorityLost: true }),
    ];
    expect(harness(cards).accessNeeds()).toEqual({ write: 0, destructive: 0 });
    expect(harness([]).accessNeeds()).toEqual({ write: 0, destructive: 0 });
  });

  it("never counts an unknown statement", () => {
    const app = harness([card("u", "SELEKT nonsense FROM")]);
    expect(app.accessNeeds()).toEqual({ write: 0, destructive: 0 });
  });

  it("points nowhere on a connection no mode can write to", () => {
    const app = harness([card("a", WRITE), card("b", DELETE)], "read", true);
    expect(app.accessNeeds()).toEqual({ write: 0, destructive: 0 });
  });
});

describe("header", () => {
  const header = () => {
    const app = Object.create(Gatekeeper.prototype);
    Object.assign(app, {
      mode: "read",
      autoEnabled: false,
      evaluator: undefined,
      settingsStore: { get: () => ({ schemaAccess: false, confirmWrites: true }) },
    });
    return (app as { headerHtml(): string }).headerHtml();
  };

  it("opens Settings from the gear, with no quick menu in between", () => {
    const html = header();
    expect(html).not.toContain("settingsPop");
    expect(html).not.toContain("Open all settings");
    expect(html).toMatch(/<button class="gear" id="settingsGear"[^>]*aria-haspopup="dialog"/);
    expect(html).toMatch(/<button class="gear"[^>]*title="Settings"/);
    expect(html).not.toMatch(/id="settingsGear"[^>]*aria-expanded/);
    // The cue finds the access selector through this id.
    expect(html).toContain('<span id="accessCtl">');
  });
});

// Each leaf rule of the stylesheet with the blocks around it.
function rules(source: string) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { selector: string; body: string; within: string[] }[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{") {
      stack.push(css.slice(start, i).trim());
      start = i + 1;
    } else if (css[i] === "}") {
      const selector = stack.pop() ?? "";
      out.push({ selector, body: css.slice(start, i), within: [...stack] });
      start = i + 1;
    }
  }
  return out;
}

describe("access cue styles", () => {
  const css = rules(readFileSync(new URL("../../ui/src/style.css", import.meta.url), "utf8"));
  const cue = css.filter((r) => r.selector.includes(".access-cue"));

  it("moves the badge only when motion is welcome", () => {
    const moving = cue.filter((r) => /animation:(?!\s*none)/.test(r.body));
    expect(moving.length).toBeGreaterThan(0);
    for (const r of moving) {
      expect(r.within, r.selector).toContain("@media (prefers-reduced-motion: no-preference)");
    }
  });

  it("keeps a badge still once it has been seen", () => {
    expect(cue.some((r) => r.selector.includes(".still") && /animation:\s*none/.test(r.body))).toBe(
      true,
    );
  });
});

describe("renderAccessCue", () => {
  // The badge's entrance plays for news only: what the app asks the patch for, call by call.
  function cueHarness(cards: Card[]) {
    const app = harness(cards) as ReturnType<typeof harness> & {
      root: { querySelector: () => object };
      shownLevel: null;
      shownTotal: number;
      renderAccessCue(): void;
    };
    Object.assign(app, { root: { querySelector: () => ({}) }, shownLevel: null, shownTotal: 0 });
    return app;
  }
  const still = () => vi.mocked(patchAccessCue).mock.calls.at(-1)?.[2];

  it("plays for an arrival or a new level, never for a repeat or a departure", () => {
    vi.mocked(patchAccessCue).mockClear();
    const cards = [card("a", WRITE)];
    const app = cueHarness(cards);
    app.renderAccessCue();
    expect(still()).toBe(false);
    app.renderAccessCue();
    expect(still()).toBe(true);
    cards.push(card("b", WRITE));
    app.renderAccessCue();
    expect(still()).toBe(false);
    cards.pop();
    app.renderAccessCue();
    expect(still()).toBe(true);
    cards.push(card("c", DELETE));
    app.mode = "write";
    app.renderAccessCue();
    expect(vi.mocked(patchAccessCue).mock.calls.at(-1)?.[1]).toEqual({ write: 0, destructive: 1 });
    expect(still()).toBe(false);
    app.mode = "destructive";
    app.renderAccessCue();
    expect(vi.mocked(patchAccessCue).mock.calls.at(-1)?.[1]).toEqual({ write: 0, destructive: 0 });
  });
});

describe("status popover styles", () => {
  const css = rules(readFileSync(new URL("../../ui/src/style.css", import.meta.url), "utf8"));
  const opening = (selector: string) =>
    css.find((r) =>
      r.selector
        .split(",")
        .map((s) => s.trim())
        .includes(selector),
    )?.body ?? "";

  // Hover waits so a pointer crossing the glyph leaves the buttons under it free; the keyboard
  // and a pointer already on the popover never wait.
  it("opens on hover after a short wait, at once from the keyboard", () => {
    expect(opening(".ag-ico:hover ~ .ag-pop")).toMatch(/visibility 0s 250ms/);
    expect(opening(".ag-ico:focus-visible ~ .ag-pop")).toMatch(/visibility 0s;/);
    expect(opening(".ag-pop:hover")).toMatch(/visibility 0s;/);
    expect(opening(".chip-db:hover ~ .ro-pop")).toMatch(/visibility 0s 250ms/);
    expect(opening(".chip-db:focus-visible ~ .ro-pop")).toMatch(/visibility 0s;/);
    expect(opening(".ro-pop:focus-within")).toMatch(/visibility 0s;/);
  });
});

describe("fitHead", () => {
  // The server glyph's row as the layout would give it: on the chip's row (top 10) when it fits,
  // on the next (top 50) when not; hiding the tag frees `freed` pixels.
  function head(room: number, need: number, freed: number, wasTight = false) {
    const attrs = new Set<string>(wasTight ? ["data-tight"] : []);
    const bar = {
      hasAttribute: (a: string) => attrs.has(a),
      setAttribute: (a: string) => attrs.add(a),
      removeAttribute: (a: string) => attrs.delete(a),
    };
    const chip = {
      getBoundingClientRect: () => ({ bottom: 40 }),
      querySelector: () => ({}),
    };
    const glyph = {
      getBoundingClientRect: () => ({
        top: need - (attrs.has("data-tight") ? freed : 0) <= room ? 10 : 50,
      }),
    };
    const parts: Record<string, unknown> = {
      ".bar": bar,
      "#conn": chip,
      "#agentLink .ag-ico": glyph,
    };
    const app = Object.create(Gatekeeper.prototype);
    app.root = { querySelector: (s: string) => parts[s] ?? null };
    (app as { fitHead(): void }).fitHead();
    return attrs.has("data-tight");
  }

  it("hides the dialect tag only when that alone keeps the glyph beside the chip", () => {
    expect(head(400, 380, 90)).toBe(false); // fits as it is
    expect(head(400, 380, 90, true)).toBe(false); // a tag hidden before comes back once it fits
    expect(head(400, 450, 90)).toBe(true); // fits once the tag is gone
    expect(head(400, 520, 90)).toBe(false); // too long either way: the tag stays
  });
});
