import { afterEach, expect, it, vi } from "vitest";
import { cells, currentConnection, labeled, moved, rail, rememberConnection } from "./rail";

afterEach(() => vi.unstubAllGlobals());

it("restores the last selection by ID without writing on startup or racing a slow save", async () => {
  const first = { profileId: crypto.randomUUID(), name: "Billing", railPosition: 1 };
  const second = { profileId: crypto.randomUUID(), name: "Stock", railPosition: 0 };
  const rows = [first, second];
  expect(currentConnection([])).toBeUndefined();
  expect(currentConnection(rows)).toBe(first);
  expect(currentConnection(rows, crypto.randomUUID())).toBe(first);
  const saved = currentConnection(rows, second.profileId);
  const remember = rememberConnection(saved.profileId);
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const invoke = vi.fn().mockReturnValueOnce(slow).mockResolvedValue(null);
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  second.name = "Warehouse";
  remember(second.profileId);
  expect(invoke).not.toHaveBeenCalled();
  expect(cells(rows, saved.profileId)).toMatch(/aria-current="true".*?Warehouse/s);
  remember(first.profileId);
  remember(second.profileId);
  expect(invoke).toHaveBeenCalledTimes(1);
  release();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke.mock.calls).toEqual(
    rows.map(({ profileId }) => ["shell", { action: "setLastConnection", profileId }]),
  );
  expect(currentConnection([first], second.profileId)).toBe(first);
});

it("inserts on either edge without activating a neighbour or changing colliding marks", () => {
  const ids = ["first", "second", "third"];
  expect(moved(ids, "third", 1)).toEqual(["first", "third", "second"]);
  expect(moved(ids, "first", 3)).toEqual(["second", "third", "first"]);
  expect(moved(ids, "second", 0)).toEqual(["second", "first", "third"]);
  for (const gap of [-1, 1, 2, 4]) expect(moved(ids, "second", gap)).toBeUndefined();
  expect(moved(ids, "missing", 0)).toBeUndefined();
  const rows = [
    { profileId: "first", name: "Atlas", railPosition: 7, pending: 2 },
    { profileId: "second", name: "ATLAS", railPosition: 0 },
    { profileId: "third", name: "New" },
  ];
  const html = cells(rows, "first");
  expect(Array.from(html.matchAll(/data-profile="(.*?)"/g), (match) => match[1])).toEqual([
    "second",
    "first",
    "third",
  ]);
  expect(Array.from(html.matchAll(/<gk-initials>(.*?)</g), (match) => match[1])).toEqual([
    "A1",
    "A",
    "N",
  ]);
  expect(html).toMatch(
    /data-profile="first">\s*<button [^>]+aria-current="true".*?class="count">2/s,
  );
  expect(rows.map((p) => p.profileId)).toEqual(ids);
  expect(cells(rows.slice(0, 1))).not.toContain("aria-keyshortcuts");
});

it("distinguishes similar connection names and escapes both the name and the mark", () => {
  const html = cells(
    ["Billing", "billing eu", "Billing UK", "Billing US", "local", "<tag>"].map((name, i) => ({
      profileId: String(i),
      name,
    })),
  );
  for (const mark of ["B", "EU", "UK", "US", "L", "&lt;"])
    expect(html).toContain(`<gk-initials>${mark}</gk-initials>`);
  expect(html).toContain("&lt;tag&gt;");
  expect(html).not.toContain("<tag>");
});

function marks(...names: string[]) {
  const html = cells(names.map((name, i) => ({ name, profileId: String(i) })));
  return Array.from(html.matchAll(/<gk-initials>([^<]+)</g), (match) => match[1]);
}

it("combines the initial and the distinguishing letter when suffixes collide", () => {
  expect(marks("Billing EU", "Billing US", "Orders EU", "Orders US")).toEqual([
    "BE",
    "BU",
    "OE",
    "OU",
  ]);
});

it("reserves distinct marks before numbering case variants or further collisions", () => {
  expect(marks("1", "Billing", "billing", "Billing 1", "Billing 2")).toEqual([
    "1",
    "B",
    "B3",
    "B1",
    "B2",
  ]);
  const many = marks(
    "Billing EU",
    "Billing UK",
    "Billing US",
    "Orders EU",
    "Orders UK",
    "Orders US",
  );
  expect(new Set(many).size).toBe(many.length);
});

it("keeps the selection on the original identity after rename and name reuse", () => {
  const html = cells(
    [
      { profileId: "new", name: "Billing" },
      { profileId: "old", name: "Accounts" },
    ],
    "old",
  );
  expect(html.match(/aria-current/g)).toHaveLength(1);
  expect(html).toMatch(/data-profile="old">\s*<button [^>]+aria-current="true"/);
  expect(html).not.toContain("disabled");
});

it("shows only active modes under each connection", () => {
  const armed = cells([
    { profileId: "a", name: "Sandbox", pending: 2, connected: true, mode: "write", auto: true },
  ]);
  expect(armed).toContain('class="count">2');
  expect(armed).toContain('aria-label="Connected"');
  expect(armed).toContain("Write");
  expect(armed).toContain("Auto mode");
  expect(cells([{ profileId: "b", name: "Local" }])).not.toContain("Auto mode");
  expect(cells([{ profileId: "b", name: "Local", pending: 0 }])).not.toMatch(
    /count|Connected|Write/,
  );
});

it("uses the tag for the letters and color, and a lock for protection only", () => {
  const rows = ["Billing", "Billing", "Atlas", "Atlas"].map((name, i) => ({
    profileId: String(i),
    name,
    readOnly: i === 3,
    tag: [
      { name: "Prod", color: "Rose" },
      { name: "Dev", color: "Mint" },
    ][i],
  }));
  expect(labeled(rows).map((p) => p.label)).toEqual(["BP", "BD", "A", "A"]);
  const html = cells(rows);
  expect(html.match(/class="ct-lock"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Atlas, Read-only connection"');
  expect(html).toContain('aria-label="Billing, Prod"');
  expect(html).not.toContain("data-connection-hint");
  expect(html).toContain('data-color="Rose" data-profile="0"');
  expect(html).toContain('data-color="Graphite" data-profile="3"');
  const same = ["Atlas", "ATLAS", "Billing", "Orders"].map((name, i) => ({
    ...rows[0],
    name,
    profileId: String(i),
  }));
  expect(labeled(same).map((p) => p.label)).toEqual(["A", "A1", "B", "O"]);
});

function sidebar() {
  class Cell {
    marks = new Set<string>();
    dataset: { profileId?: string; profile: string };
    offsetHeight = 74;
    classList = {
      add: (name: string) => void this.marks.add(name),
      remove: (name: string) => void this.marks.delete(name),
    };
    constructor(profile: string) {
      this.dataset = { profile };
    }
    closest() {
      return this;
    }
    setAttribute(name: string) {
      this.marks.add(name);
    }
    removeAttribute(name: string) {
      this.marks.delete(name);
    }
  }
  const invoke = vi.fn().mockResolvedValue(undefined);
  const page = Object.assign(new EventTarget(), { __TAURI__: { core: { invoke } } });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("Element", Cell);
  vi.stubGlobal("CSS", { escape: String });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const nodes = ["first", "second", "third"].map((id) => new Cell(id));
  const list = Object.assign(new EventTarget(), {
    children: nodes,
    firstElementChild: nodes[0],
    lastElementChild: nodes[2],
    isConnected: true,
    scrollTop: 0,
    clientHeight: 222,
    scrollHeight: 222,
    parentElement: { querySelector: () => ({}) },
    getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 222 }),
    captured: false,
    hasPointerCapture() {
      return this.captured;
    },
    releasePointerCapture(this: EventTarget & { captured: boolean }) {
      this.captured = false;
      this.dispatchEvent(new Event("lostpointercapture"));
    },
    querySelector: (selector: string) =>
      nodes.find((n) =>
        selector === ".moving" || selector === "[data-insert]"
          ? n.marks.has(selector.replace(/[.[\]]/g, ""))
          : selector.includes(`"${n.dataset.profile}"`),
      ) ?? null,
  });
  const profiles = nodes.map((n) => ({ profileId: n.dataset.profile, name: n.dataset.profile }));
  const element = list as unknown as HTMLElement;
  rail(element, profiles, () => "", vi.fn());
  const send = (type: string, y: number, buttons: number, outside = false, button = 0) => {
    const event = { pointerId: 1, isPrimary: true, button, buttons, clientX: 50, clientY: y };
    page.dispatchEvent(Object.assign(new Event(type), event));
    if (type === "pointerdown" && !outside)
      element.onpointerdown!({ ...event, target: nodes[Math.floor(y / 74)] } as never);
    if (type === "mousedown" && !outside) list.dispatchEvent(Object.assign(new Event(type), event));
    // Only a trusted move takes the capture. A scripted one cannot be trusted.
    if (type === "pointermove" && dragging()) list.captured = true;
  };
  const press = (y: number, outside = false) => {
    send("pointerdown", y, 1, outside);
    send("mousedown", y, 1, outside);
  };
  const click = () => {
    const event = Object.assign(new Event("click", { cancelable: true }), { detail: 1 });
    return list.dispatchEvent(event);
  };
  const dragging = () => nodes.some((n) => n.marks.size > 0);
  const captured = () => list.captured;
  return { send, press, click, dragging, captured, invoke };
}

it("never moves a connection with no button held, nor on the release that follows", () => {
  const { send, press, click, dragging, captured, invoke } = sidebar();
  for (const held of [0, 1])
    for (const next of ["inside", "outside", "hidden", "fast", "fast outside"]) {
      press(185);
      send("pointermove", 20, held);
      expect([dragging(), captured()]).toEqual([!!held, !!held]);
      // The release was lost. The pointer moves on with nothing pressed.
      send("pointermove", 30, 0);
      expect([dragging(), captured()]).toEqual([false, false]);
      const outside = next.endsWith("outside");
      if (next === "hidden" || next.startsWith("fast")) {
        // WebKit then reports the next press as a move, already released if the click was fast.
        send("pointermove", 35, next === "hidden" ? 1 : 0);
        send("mousedown", 35, 1, outside);
      } else press(35, outside);
      send("pointerup", 35, 0);
      expect(dragging()).toBe(false);
      if (!outside) expect(click()).toBe(true);
    }
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps the click after a drag that ended with the window losing focus", () => {
  const { send, press, click, dragging, invoke } = sidebar();
  press(185);
  send("pointermove", 20, 1);
  send("blur", 20, 0);
  expect(dragging()).toBe(false);
  expect(click()).toBe(false);
  send("pointermove", 35, 1);
  send("mousedown", 35, 1);
  send("pointerup", 35, 0);
  expect(click()).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps a real drag and a real click when the last move arrives after the release", () => {
  const { send, press, click, dragging, invoke } = sidebar();
  press(185);
  send("pointermove", 100, 0);
  send("pointerup", 185, 0);
  expect(click()).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
  press(185);
  send("pointermove", 100, 1);
  send("pointermove", 20, 0);
  send("pointerup", 20, 0);
  expect(click()).toBe(false);
  expect(dragging()).toBe(false);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("shell", {
    action: "orderConnections",
    profileIds: ["third", "first", "second"],
  });
});

it("moves only the connection pressed last when an earlier release was lost", () => {
  const { send, press, invoke } = sidebar();
  press(185);
  press(100);
  send("pointermove", 20, 1);
  send("pointerup", 20, 0);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("shell", {
    action: "orderConnections",
    profileIds: ["second", "first", "third"],
  });
});

it("ends a stuck drag when the next press comes on the spot, and ignores a right click", () => {
  const { send, press, click, dragging, invoke } = sidebar();
  press(185);
  send("pointermove", 20, 1);
  // The release was lost, and WebKit reports the next press as a held move and its mousedown.
  send("pointermove", 20, 1);
  send("mousedown", 20, 1);
  expect(dragging()).toBe(false);
  send("pointerup", 20, 0);
  expect(click()).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
  press(185);
  send("pointermove", 20, 1);
  send("mousedown", 20, 3, false, 2);
  expect(dragging()).toBe(true);
  send("pointerup", 20, 0);
  expect(click()).toBe(false);
  expect(invoke).toHaveBeenCalledOnce();
});

it("ends a drag whose release was lost on a press of any button", () => {
  const { send, press, invoke } = sidebar();
  press(185);
  send("pointermove", 20, 1);
  send("pointermove", 20, 0);
  send("pointermove", 20, 4);
  send("mousedown", 20, 4, false, 1);
  send("pointerup", 20, 0);
  expect(invoke).not.toHaveBeenCalled();
});
