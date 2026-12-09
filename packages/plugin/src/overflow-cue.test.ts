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

function fakes(content = 300, view = 300, { focused = false } = {}) {
  const classes = new Set<string>();
  const frame = {
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  const attrs = new Map<string, string>();
  const on: Record<string, (() => void) | undefined> = {};
  const listen = (type: string, fn: () => void) => {
    on[type] = fn;
  };
  const unlisten = (type: string, fn: () => void) => {
    if (on[type] === fn) on[type] = undefined;
  };
  // The box's bottom edge on screen; the dialog's viewport is 800px high.
  const rect = { bottom: 500 };
  const box = {
    clientHeight: view,
    scrollHeight: content,
    scrollTop: 0,
    ownerDocument: {
      activeElement: null as unknown,
      defaultView: { innerHeight: 800 },
      addEventListener: listen,
      removeEventListener: unlisten,
    },
    getBoundingClientRect: () => rect,
    set tabIndex(v: number) {
      attrs.set("tabindex", String(v));
    },
    setAttribute: vi.fn((k: string, v: string) => attrs.set(k, v)),
    removeAttribute: (k: string) => attrs.delete(k),
    addEventListener: listen,
    removeEventListener: unlisten,
  };
  if (focused) box.ownerDocument.activeElement = box;
  let resized: () => void = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(fn: () => void) {
        resized = fn;
      }
      observe() {}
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
    frame as unknown as HTMLElement,
    box as unknown as HTMLElement,
    ended,
  );
  const scrollTo = (top: number) => {
    box.scrollTop = top;
    on.scroll?.();
  };
  return {
    classes,
    attrs,
    box,
    rect,
    on,
    scrollTo,
    resize: () => resized(),
    disconnect,
    dispose,
    ended,
  };
}

describe("overflowCue", () => {
  afterEach(() => vi.unstubAllGlobals());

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
    expect(f.on.scroll).toBeUndefined();
  });

  it("keeps the tab stop of a focused box that comes to fit, until the focus leaves it", () => {
    const f = fakes(900, 300, { focused: true });
    f.box.clientHeight = 900;
    f.resize();
    // Dropping it now would drop the focus out of the dialog.
    expect(f.attrs.get("tabindex")).toBe("0");
    f.box.ownerDocument.activeElement = null;
    f.on.blur?.();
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
    f.on.scroll?.();
    expect(f.ended).not.toHaveBeenCalled();
    // The dialog's own scroll is enough once the box sits at its end.
    f.box.scrollTop = 600;
    f.rect.bottom = 1000;
    f.on.scroll?.();
    f.rect.bottom = 700;
    f.on.scroll?.();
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
    expect(f.on.scroll).toBeUndefined();
    expect(f.on.blur).toBeUndefined();
  });
});
