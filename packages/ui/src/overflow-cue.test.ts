import { afterEach, describe, expect, it, vi } from "vitest";
import { overflowCue, overflowState } from "./overflow-cue";

describe("overflowState", () => {
  it("shows nothing while the content fits", () => {
    expect(overflowState(300, 300, 0)).toEqual({ overflows: false, more: false });
  });

  it("keeps a one-pixel overflow scrollable without a hint for it", () => {
    expect(overflowState(300, 301, 0)).toEqual({ overflows: true, more: false });
  });

  it("says more lies below until the end is in view", () => {
    expect(overflowState(300, 900, 0)).toEqual({ overflows: true, more: true });
    expect(overflowState(300, 900, 598)).toEqual({ overflows: true, more: true });
    expect(overflowState(300, 900, 600)).toEqual({ overflows: true, more: false });
    // A zoomed scroll position stops a fraction short of the end.
    expect(overflowState(300, 900, 599.5)).toEqual({ overflows: true, more: false });
  });

  it("counts the end as in view once the last line is, its bottom padding still below", () => {
    expect(overflowState(300, 900, 588, 12)).toEqual({ overflows: true, more: false });
    expect(overflowState(300, 900, 587, 12)).toEqual({ overflows: true, more: true });
    // Only padding overflows: every line is in view from the start.
    expect(overflowState(300, 305, 0, 12)).toEqual({ overflows: true, more: false });
  });
});

// Listeners as a browser keeps them: by type and capture flag. A scroll does not bubble, so only a
// capturing listener on the document sees both the box's scroll and the dialog's around it.
function target() {
  const on = new Map<string, () => void>();
  const key = (type: string, opts?: boolean | AddEventListenerOptions) =>
    `${type}:${typeof opts === "boolean" ? opts : Boolean(opts?.capture)}`;
  return {
    on,
    addEventListener: (type: string, fn: () => void, opts?: boolean | AddEventListenerOptions) =>
      on.set(key(type, opts), fn),
    removeEventListener: (type: string, fn: () => void, opts?: boolean | EventListenerOptions) => {
      if (on.get(key(type, opts)) === fn) on.delete(key(type, opts));
    },
  };
}

function fakes(
  content = 300,
  view = 300,
  {
    focused = false,
    card = false,
    rewrap = 0,
    direct = true,
    outer = { top: 0, bottom: 800 },
    painted = true,
  } = {},
) {
  const classes = new Set<string>();
  const frame = {
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  const attrs = new Map<string, string>();
  const doc = {
    ...target(),
    hidden: false,
    activeElement: null as unknown,
    defaultView: { innerHeight: 800 },
  };
  const inbox = { inert: false, dataset: {} as { loading?: string } };
  const thread = {} as HTMLElement;
  const note = { id: "why", hidden: true };
  const request = { sqlPinned: false };
  let changed = () => {};
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(fn: () => void) {
        changed = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  const own = target();
  // The box's bottom edge on screen; the dialog's viewport is 800px high.
  const bottom = rewrap ? 450 : 500;
  const rect = { top: bottom - view, bottom };
  const pane = { top: 100, bottom: 600, scrollTop: 0 };
  const bar = { top: 450 };
  const box = {
    clientHeight: view,
    classList: {
      add(k: string) {
        classes.add(k);
        rect.bottom += rewrap;
      },
    },
    scrollHeight: content,
    scrollTop: 0,
    ownerDocument: doc,
    getBoundingClientRect: () => rect,
    set tabIndex(v: number) {
      attrs.set("tabindex", String(v));
    },
    setAttribute: vi.fn((k: string, v: string) => attrs.set(k, v)),
    removeAttribute: (k: string) => attrs.delete(k),
    addEventListener: own.addEventListener,
    removeEventListener: own.removeEventListener,
  };
  if (focused) doc.activeElement = box;
  let resized: () => void = () => {};
  const observed = new Set<HTMLElement>();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(fn: () => void) {
        resized = fn;
      }
      observe(el: HTMLElement) {
        observed.add(el);
      }
      disconnect = disconnect;
    },
  );
  // .sql's own metrics: 12px padding, 12px text on a 1.55 line, so 16.3px of slack at the end.
  vi.stubGlobal("getComputedStyle", () => ({
    paddingBottom: "12px",
    lineHeight: "18.6px",
    fontSize: "12px",
  }));
  const ended = vi.fn();
  const dispose = overflowCue(
    direct ? (frame as unknown as HTMLElement) : null,
    box as unknown as HTMLElement,
    ended,
    card
      ? {
          request,
          outer: { getBoundingClientRect: () => outer } as HTMLElement,
          pane: {
            getBoundingClientRect: () => pane,
            get scrollTop() {
              return pane.scrollTop;
            },
            closest: (selector: string) => (selector === ".messages" ? thread : inbox),
          } as unknown as HTMLElement,
          bar: { getBoundingClientRect: () => bar } as HTMLElement,
          note: note as HTMLElement,
        }
      : undefined,
  );
  // A browser reports each observed size once, before the paint.
  if (painted) resized();
  // Any scroll in the document, the box's or the dialog's.
  const scroll = () => doc.on.get("scroll:true")?.();
  const scrollTo = (top: number) => {
    box.scrollTop = top;
    scroll();
  };
  const blur = () => own.on.get("blur:false")?.();
  return {
    classes,
    attrs,
    box,
    rect,
    pane,
    inbox,
    thread,
    request,
    note,
    changed: () => changed(),
    bar,
    observed,
    doc,
    own,
    scroll,
    scrollTo,
    blur,
    resize: () => resized(),
    disconnect,
    dispose,
    ended,
  };
}

describe("overflowCue", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not take the end as shown before the conversation has put its scroll back", () => {
    // Its last line stands just above the actions.
    const f = fakes(300, 300, { card: true, rewrap: 0.1, painted: false });
    expect(f.ended).not.toHaveBeenCalled();
    f.resize();
    expect(f.ended).toHaveBeenCalledTimes(1);
  });

  it("waits for the last line to clear both the conversation header and the message field", () => {
    const outer = { top: 100, bottom: 420 };
    const f = fakes(300, 300, { card: true, outer });
    f.bar.top = 550;
    f.resize();
    expect(f.ended).not.toHaveBeenCalled();
    outer.top = 495;
    outer.bottom = 700;
    f.scroll();
    expect(f.ended).not.toHaveBeenCalled();
    outer.top = 100;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("pins Copy on a two-step card without adding a hold or tab stop", () => {
    const f = fakes(300, 300, { card: true, direct: false });
    expect(f.request.sqlPinned).toBe(true);
    expect(f.classes.has("pinned")).toBe(true);
    expect(f.attrs.size).toBe(0);
    expect(f.note.hidden).toBe(true);
    expect(f.ended).not.toHaveBeenCalled();
    f.rect.bottom = 450;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("measures a restored scroll position after sticky Copy narrows the SQL", () => {
    const f = fakes(420, 420, { card: true, rewrap: 38 });
    expect(f.ended).not.toHaveBeenCalled();
    expect(f.note.hidden).toBe(false);
    f.rect.bottom = 450;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("keeps the card layout steady as the whole statement scrolls into view", () => {
    const f = fakes(300, 300, { card: true });
    f.pane.scrollTop = 60;
    f.rect.top -= 60;
    f.rect.bottom -= 60;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
    expect(f.attrs.get("tabindex")).toBe("0");
  });

  it("only shows the card note after the first visible measurement calls for it", () => {
    const f = fakes(0, 0, { card: true });
    expect(f.note.hidden).toBe(true);
    f.inbox.inert = true;
    f.box.clientHeight = 300;
    f.box.scrollHeight = 300;
    f.resize();
    expect(f.note.hidden).toBe(true);
    f.inbox.inert = false;
    f.changed();
    expect(f.note.hidden).toBe(false);
    expect(f.attrs.get("aria-describedby")).toBe("why");
  });

  it("holds the card behind its sticky bar and makes the SQL a keyboard stop", () => {
    const f = fakes(300, 300, { card: true });
    expect(f.ended).not.toHaveBeenCalled();
    expect(f.classes.has("more")).toBe(true);
    expect(f.attrs.get("tabindex")).toBe("0");
    f.rect.bottom = 467;
    f.scroll();
    expect(f.ended).not.toHaveBeenCalled();
    f.rect.bottom = 464.5;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
    f.rect.bottom = 500;
    f.scroll();
    expect(f.classes.has("more")).toBe(true);
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("does not count the end above the pane or under a modal or a hidden tab", () => {
    const f = fakes(300, 300, { card: true });
    f.rect.bottom = 110;
    f.scroll();
    expect(f.ended).not.toHaveBeenCalled();
    expect(f.classes.has("more")).toBe(false);
    f.inbox.inert = true;
    f.rect.bottom = 410;
    f.resize();
    expect(f.ended).not.toHaveBeenCalled();
    f.doc.hidden = true;
    f.inbox.inert = false;
    f.changed();
    expect(f.ended).not.toHaveBeenCalled();
    f.inbox.dataset.loading = "true";
    f.doc.hidden = false;
    f.doc.on.get("visibilitychange:false")?.();
    expect(f.ended).not.toHaveBeenCalled();
    delete f.inbox.dataset.loading;
    f.changed();
    expect(f.ended).toHaveBeenCalledOnce();
    f.dispose();
    expect(f.doc.on.size).toBe(0);
  });

  it("releases on resize only when both the pane and the actions leave the end visible", () => {
    const f = fakes(300, 300, { card: true });
    expect(f.observed.size).toBe(5);
    expect(f.observed.has(f.thread)).toBe(true);
    f.pane.bottom = 400;
    f.bar.top = 520;
    f.resize();
    expect(f.ended).not.toHaveBeenCalled();
    f.pane.bottom = 550;
    f.resize();
    expect(f.ended).toHaveBeenCalledOnce();
    expect(f.attrs.size).toBe(0);
  });

  it("cues and takes the focus only while the box overflows", () => {
    const f = fakes();
    expect([...f.classes]).toEqual([]);
    expect(f.attrs.size).toBe(0);
    f.box.scrollHeight = 900;
    f.resize();
    expect([...f.classes]).toEqual(["more"]);
    expect(Object.fromEntries(f.attrs)).toEqual({
      tabindex: "0",
      role: "region",
      "aria-label": "SQL statement",
    });
  });

  it("drops the hint once scrolled to the end, and brings it back on the way up", () => {
    const f = fakes();
    f.box.scrollHeight = 900;
    f.resize();
    const written = f.box.setAttribute.mock.calls.length;
    f.scrollTo(600);
    expect([...f.classes]).toEqual([]);
    expect(f.attrs.get("tabindex")).toBe("0");
    // Scrolling leaves the focused region's semantics alone.
    expect(f.box.setAttribute.mock.calls.length).toBe(written);
    f.scrollTo(200);
    expect(f.classes.has("more")).toBe(true);
  });

  it("follows a resize that lets the statement fit, then stops listening", () => {
    const f = fakes();
    f.box.scrollHeight = 900;
    f.resize();
    f.box.clientHeight = 900;
    f.resize();
    expect([...f.classes]).toEqual([]);
    expect(f.attrs.size).toBe(0);
    f.dispose();
    expect(f.disconnect).toHaveBeenCalledOnce();
    expect(f.doc.on.size + f.own.on.size).toBe(0);
  });

  it("keeps the tab stop of a focused box that comes to fit, until the focus leaves it", () => {
    const f = fakes(900, 300, { focused: true });
    f.box.clientHeight = 900;
    f.resize();
    // Dropping it now would drop the focus out of the dialog.
    expect(f.attrs.get("tabindex")).toBe("0");
    f.box.ownerDocument.activeElement = null;
    f.blur();
    expect(f.attrs.size).toBe(0);
  });

  it("reports the end once it has been in view, and only once", () => {
    const fits = fakes();
    expect(fits.ended).toHaveBeenCalledOnce();
    const f = fakes(900);
    expect(f.ended).not.toHaveBeenCalled();
    f.scrollTo(300);
    expect(f.ended).not.toHaveBeenCalled();
    f.scrollTo(600);
    f.scrollTo(0);
    f.scrollTo(600);
    expect(f.ended).toHaveBeenCalledOnce();
    // A taller window that shows the whole statement shows its end too.
    const g = fakes(900);
    g.box.clientHeight = 900;
    g.resize();
    expect(g.ended).toHaveBeenCalledOnce();
  });

  it("reports the end where zoom or a line scrolled into view leaves the scroll short of it", () => {
    // Zoom: the scroll stops up to 2px short of its maximum.
    const zoomed = fakes(900);
    zoomed.scrollTo(600 - 1.96);
    expect(zoomed.ended).toHaveBeenCalledOnce();
    // The last line scrolled into view: its half-leading and the padding stay below.
    const line = fakes(900);
    line.scrollTo(600 - 14.5);
    expect(line.ended).toHaveBeenCalledOnce();
    const above = fakes(900);
    above.scrollTo(600 - 17);
    expect(above.ended).not.toHaveBeenCalled();
  });

  it("counts the end only once the dialog around the box shows it too", () => {
    const f = fakes(900);
    f.rect.bottom = 1000;
    f.scrollTo(600);
    expect(f.ended).not.toHaveBeenCalled();
    // Back to the top, then the dialog scrolls to the box's bottom: the last line never showed.
    f.scrollTo(0);
    f.rect.bottom = 700;
    f.scroll();
    expect(f.ended).not.toHaveBeenCalled();
    // The dialog's own scroll is enough once the box sits at its end.
    f.box.scrollTop = 600;
    f.rect.bottom = 1000;
    f.scroll();
    f.rect.bottom = 700;
    f.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
    // A clip that hides only the padding under the last line leaves that line on screen.
    const padded = fakes(900);
    padded.rect.bottom = 810;
    padded.scrollTo(600);
    expect(padded.ended).toHaveBeenCalledOnce();
  });

  it("decides nothing until the box has a size, as in a tab hidden at mount", () => {
    const f = fakes(0, 0);
    expect(f.ended).not.toHaveBeenCalled();
    expect([...f.classes]).toEqual([]);
    f.box.clientHeight = 300;
    f.box.scrollHeight = 900;
    f.resize();
    expect(f.ended).not.toHaveBeenCalled();
    expect([...f.classes]).toEqual(["more"]);
  });

  it("stops listening once disposed", () => {
    const f = fakes(900);
    f.dispose();
    expect(f.disconnect).toHaveBeenCalledOnce();
    expect(f.doc.on.size + f.own.on.size).toBe(0);
  });

  it("keeps the hint while the dialog still hides the last line, the box at its own end", () => {
    const f = fakes(900);
    f.rect.bottom = 840;
    f.scrollTo(600);
    expect([...f.classes]).toEqual(["more"]);
    expect(f.ended).not.toHaveBeenCalled();
    f.rect.bottom = 780;
    f.scroll();
    expect([...f.classes]).toEqual([]);
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("leaves a statement that fits alone, whatever the dialog hides of its box", () => {
    const f = fakes(300);
    f.rect.bottom = 1000;
    f.scroll();
    expect([...f.classes]).toEqual([]);
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("listens to the document's scrolls while it captures, and to nothing once disposed", () => {
    const f = fakes(900);
    expect([...f.doc.on.keys()]).toEqual(["scroll:true", "visibilitychange:false"]);
    expect([...f.own.on.keys()]).toEqual(["blur:false"]);
    f.dispose();
    expect(f.doc.on.size + f.own.on.size).toBe(0);
  });
});
