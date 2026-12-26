import { afterEach, expect, it, vi } from "vitest";
import { menuExit, showConfirmation } from "./sheet";

afterEach(() => vi.unstubAllGlobals());

it("keeps Quit in place when a request expires underneath, within the resized window", () => {
  const replaceSync = vi.fn();
  const parent = { top: 100, height: 400 };
  vi.stubGlobal("document", {
    querySelectorAll: () => [{ getBoundingClientRect: () => parent }],
    adoptedStyleSheets: [],
  });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("innerHeight", 760);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "16px" }));
  vi.stubGlobal(
    "CSSStyleSheet",
    class {
      replaceSync = replaceSync;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const quit = Object.assign(new EventTarget(), {
    classList: { contains: () => false, add: vi.fn() },
    showModal: vi.fn(),
    dataset: {},
    getBoundingClientRect: () => ({ height: 200 }),
  });
  const resize = () => window.dispatchEvent(new Event("resize"));
  showConfirmation(quit as unknown as HTMLDialogElement);
  expect(replaceSync).toHaveBeenLastCalledWith(expect.stringContaining("top: 200px"));
  parent.height = 500;
  resize();
  expect(replaceSync).toHaveBeenLastCalledWith(expect.stringContaining("top: 250px"));
  parent.height = parent.top = 0;
  resize();
  expect(replaceSync).toHaveBeenLastCalledWith(expect.stringContaining("top: 250px"));
  vi.stubGlobal("innerHeight", 400);
  resize();
  expect(replaceSync).toHaveBeenLastCalledWith(expect.stringContaining("top: 184px"));
  quit.dispatchEvent(new Event("close"));
  expect(document.adoptedStyleSheets).toEqual([]);
});

it("keeps a pending menu command across a refresh but never closes a new editor or dialog", async () => {
  let host: object | null = {};
  let editor = false;
  let modal = false;
  const close = vi.fn(() => {
    host = null;
  });
  const stale = vi.fn();
  let page = { click: stale };
  vi.stubGlobal("document", { querySelector: () => modal });
  const main = {
    querySelector(selector: string) {
      if (selector === ".sheet-host[open]") return host;
      if (selector.includes(".profile")) return editor;
      return host ? page : null;
    },
  } as HTMLElement;
  const command = async () => {
    const leave = menuExit(main);
    await Promise.resolve();
    return leave?.();
  };
  const refreshed = command();
  page = { click: close };
  expect(await refreshed).toBe(true);
  expect(stale).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();

  const opened = command();
  host = {};
  expect(await opened).toBe(false);
  const changed = command();
  editor = true;
  expect(await changed).toBe(false);
  editor = false;
  const covered = command();
  modal = true;
  expect(await covered).toBe(false);
  expect(close).toHaveBeenCalledOnce();
});
