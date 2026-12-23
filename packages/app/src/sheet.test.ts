import { afterEach, expect, it, vi } from "vitest";
import { menuExit } from "./sheet";

afterEach(() => vi.unstubAllGlobals());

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
