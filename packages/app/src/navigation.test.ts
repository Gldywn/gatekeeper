import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function tabs(saved?: string[]) {
  const { bindTabs, setFirstTab } = await import("./navigation");
  const invoke = vi.fn().mockRejectedValue(Error("Read only"));
  const app = Object.assign(new EventTarget(), { __TAURI__: { core: { invoke } } });
  const editor = {};
  const page = { activeElement: editor, querySelector: () => null };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", app);
  setFirstTab(true, saved);
  const style = { setProperty: vi.fn(), removeProperty: vi.fn() };
  const classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  const buttons = ["Queue", "Ask", "Schema", "Audit"].map((name) =>
    Object.assign(new EventTarget(), {
      id: `tab${name}`,
      style,
      classList,
      closest() {
        return this;
      },
      focus() {
        page.activeElement = this;
      },
      getBoundingClientRect() {
        const left = buttons.findIndex((b) => b.id === `tab${name}`) * 100;
        return { left, right: left + 100, width: 100 };
      },
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => true,
      releasePointerCapture: vi.fn(),
    }),
  );
  type Button = (typeof buttons)[number];
  const controls = {
    nextElementSibling: { textContent: "" },
    lastElementChild: buttons.at(-1),
    style,
    classList,
    querySelectorAll: () => buttons,
    querySelector: (selector: string) => buttons.find((b) => `#${b.id}` === selector),
    prepend(button: Button) {
      if (button !== buttons[0]) this.insertBefore(button, buttons[0]);
    },
    insertBefore(button: Button, next: Button) {
      buttons.splice(buttons.indexOf(button), 1);
      buttons.splice(buttons.indexOf(next), 0, button);
      if (page.activeElement === button) page.activeElement = {};
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 45 }),
  };
  const bar = controls as unknown as HTMLElement;
  const select = vi.fn();
  const detach = bindTabs(bar, select);
  const order = () => buttons.map((b) => b.id.slice(3));
  const key = (i: number, key: string, shiftKey = false) => {
    bar.onkeydown!({
      key,
      shiftKey,
      target: buttons[i],
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
  };
  function pointer(i: number, dx: number, cancel?: string) {
    const target = buttons[i];
    const down = {
      button: 0,
      pointerId: 3,
      isPrimary: true,
      target,
      clientX: i * 100 + 50,
      clientY: 20,
    };
    bar.onpointerdown!(down as unknown as PointerEvent);
    const send = (type: string) =>
      target.dispatchEvent(
        Object.assign(new Event(type), { pointerId: 3, clientX: down.clientX + dx, clientY: 20 }),
      );
    send("pointermove");
    if (cancel === "Escape")
      app.dispatchEvent(Object.assign(new Event("keydown"), { key: cancel }));
    else if (cancel === "blur" || cancel === "resize") app.dispatchEvent(new Event(cancel));
    else if (cancel) send(cancel);
    send("pointerup");
    bar.onclick!({ target, detail: 1 } as unknown as PointerEvent);
  }
  return { order, buttons, key, pointer, select, invoke, detach, page, editor, setFirstTab };
}
it("keeps the chosen startup tab independent of all six orders and follows DOM order", async () => {
  const { order, buttons, key, select, page, setFirstTab } = await tabs(["Ask", "Queue", "Queue"]);
  expect(order()).toEqual(["Ask", "Queue", "Schema", "Audit"]);
  const seen = new Set([order().join()]);
  for (const i of [1, 2, 1, 2, 1]) {
    const button = buttons[i];
    button.focus();
    key(i, "ArrowLeft", true);
    expect(page.activeElement).toBe(button);
    expect(order()[3]).toBe("Audit");
    seen.add(order().join());
  }
  expect(seen.size).toBe(6);
  expect(select).not.toHaveBeenCalled();
  const previous = order();
  setFirstTab(false);
  key(3, "ArrowLeft", true);
  key(2, "ArrowRight", true);
  expect(order()).toEqual(previous);
  for (const [i, k, j] of [
    [3, "ArrowRight", 0],
    [0, "ArrowLeft", 3],
    [1, "End", 3],
    [3, "Home", 0],
  ] as const) {
    key(i, k);
    expect(select).toHaveBeenLastCalledWith(buttons[j], false);
  }
});
it("treats a small movement as a click and never activates after a drag or cancellation", async () => {
  const { order, pointer, invoke, select, editor, page, buttons } = await tabs([
    "Schema",
    "Ask",
    "Queue",
  ]);
  for (const cancel of ["Escape", "blur", "resize", "pointercancel", "lostpointercapture"]) {
    pointer(0, 200, cancel);
    expect(order()[0]).toBe("Schema");
  }
  pointer(0, 6);
  pointer(0, 300);
  pointer(3, -300);
  expect(invoke).not.toHaveBeenCalled();
  pointer(0, 200);
  expect(order()).toEqual(["Ask", "Queue", "Schema", "Audit"]);
  expect(page.activeElement).toBe(editor);
  expect(select).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("shell", {
    action: "setTabOrder",
    order: ["Ask", "Queue", "Schema"],
  });
  await Promise.resolve();
  pointer(1, 3);
  expect(select).toHaveBeenCalledExactlyOnceWith(buttons[1], true);
  expect(order()[2]).toBe("Schema");
});
