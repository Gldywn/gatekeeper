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
});

function fakes(content = 300) {
  const classes = new Set<string>();
  const frame = {
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  const attrs = new Map<string, string>();
  const on: Record<string, () => void> = {};
  const box = {
    clientHeight: 300,
    scrollHeight: content,
    scrollTop: 0,
    set tabIndex(v: number) {
      attrs.set("tabindex", String(v));
    },
    setAttribute: vi.fn((k: string, v: string) => attrs.set(k, v)),
    removeAttribute: (k: string) => attrs.delete(k),
    addEventListener: (type: string, fn: () => void) => {
      on[type] = fn;
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (on[type] === fn) delete on[type];
    },
  };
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
  const ended = vi.fn();
  const dispose = overflowCue(
    frame as unknown as HTMLElement,
    box as unknown as HTMLElement,
    ended,
  );
  return { classes, attrs, box, on, resize: () => resized(), disconnect, dispose, ended };
}

describe("overflowCue", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("cues and takes the focus only while the box overflows", () => {
    const f = fakes();
    expect([...f.classes]).toEqual([]);
    expect(f.attrs.size).toBe(0);
    f.box.scrollHeight = 900;
    f.resize();
    expect([...f.classes].sort()).toEqual(["more", "overflows"]);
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
    f.box.scrollTop = 600;
    f.on.scroll();
    expect([...f.classes]).toEqual(["overflows"]);
    expect(f.attrs.get("tabindex")).toBe("0");
    // Scrolling leaves the focused region's semantics alone.
    expect(f.box.setAttribute.mock.calls.length).toBe(written);
    f.box.scrollTop = 200;
    f.on.scroll();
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

  it("reports the end once it has been in view, and only once", () => {
    const fits = fakes();
    expect(fits.ended).toHaveBeenCalledOnce();
    const f = fakes(900);
    expect(f.ended).not.toHaveBeenCalled();
    f.box.scrollTop = 300;
    f.on.scroll();
    expect(f.ended).not.toHaveBeenCalled();
    f.box.scrollTop = 600;
    f.on.scroll();
    f.box.scrollTop = 0;
    f.on.scroll();
    f.box.scrollTop = 600;
    f.on.scroll();
    expect(f.ended).toHaveBeenCalledOnce();
    // A taller window that shows the whole statement shows its end too.
    const g = fakes(900);
    g.box.clientHeight = 900;
    g.resize();
    expect(g.ended).toHaveBeenCalledOnce();
  });
});
