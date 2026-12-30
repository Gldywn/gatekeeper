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
  const marks = new Set<string>();
  const classList = {
    add: (name: string) => void marks.add(name),
    remove: (name: string) => void marks.delete(name),
    toggle: vi.fn(),
  };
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
      captured: false,
      setPointerCapture() {
        this.captured = true;
      },
      hasPointerCapture() {
        return this.captured;
      },
      releasePointerCapture(this: EventTarget & { captured: boolean }) {
        this.captured = false;
        this.dispatchEvent(new Event("lostpointercapture"));
      },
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
  function press(i: number, hidden = false) {
    const target = buttons[i];
    const down = {
      button: 0,
      pointerId: 3,
      isPrimary: true,
      target,
      clientX: i * 100 + 50,
      clientY: 20,
    };
    const mouse = (button = 0) => {
      app.dispatchEvent(Object.assign(new Event("mousedown"), { button }));
      bar.onmousedown!({ button, preventDefault: vi.fn() } as unknown as MouseEvent);
    };
    // After a lost release, WebKit reports the next press as a move and its mousedown.
    if (!hidden) {
      app.dispatchEvent(new Event("pointerdown"));
      bar.onpointerdown!(down as unknown as PointerEvent);
      mouse();
    }
    const click = () => bar.onclick!({ target, detail: 1 } as unknown as PointerEvent);
    const send = (type: string, dx = 0, held = 1) =>
      (type === "pointercancel" || type === "lostpointercapture" ? target : app).dispatchEvent(
        Object.assign(new Event(type), {
          pointerId: 3,
          buttons: held,
          clientX: down.clientX + dx,
          clientY: 20,
        }),
      );
    return { send, mouse, click };
  }
  function pointer(i: number, dx: number, cancel?: string) {
    const { send, click } = press(i);
    send("pointermove", dx);
    if (cancel === "Escape")
      app.dispatchEvent(Object.assign(new Event("keydown"), { key: cancel }));
    else if (cancel === "blur" || cancel === "resize") app.dispatchEvent(new Event(cancel));
    else if (cancel) send(cancel, dx);
    send("pointerup", dx, 0);
    click();
  }
  const moving = () => marks.has("moving");
  return {
    order,
    buttons,
    key,
    press,
    pointer,
    moving,
    select,
    invoke,
    detach,
    page,
    editor,
    setFirstTab,
  };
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

it("never moves a tab with no button held, nor on the release that follows", async () => {
  const { order, press, moving, invoke, select, buttons } = await tabs();
  const before = order();
  for (const held of [0, 1])
    for (const next of ["seen", "hidden", "fast"]) {
      const { send } = press(0);
      send("pointermove", 200, held);
      expect(moving()).toBe(!!held);
      // The release was lost. The pointer moves on with nothing pressed.
      send("pointermove", 210, 0);
      expect(moving()).toBe(false);
      expect(buttons[0].hasPointerCapture()).toBe(false);
      select.mockClear();
      const { send: then, mouse, click } = press(1, next !== "seen");
      if (next !== "seen") {
        // A fast click is already released when its press is reported.
        then("pointermove", 0, next === "fast" ? 0 : 1);
        mouse();
      }
      then("pointerup", 0, 0);
      click();
      expect(select).toHaveBeenCalledExactlyOnceWith(buttons[1], true);
      expect(order()).toEqual(before);
    }
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps the click after a drag that ended with the window losing focus", async () => {
  const { order, press, pointer, select, buttons } = await tabs();
  const before = order();
  pointer(0, 200, "blur");
  expect(select).not.toHaveBeenCalled();
  const { mouse, click } = press(1, true);
  mouse();
  click();
  expect(select).toHaveBeenCalledExactlyOnceWith(buttons[1], true);
  expect(order()).toEqual(before);
});

it("keeps a real drag and a real click when the last move arrives after the release", async () => {
  const { order, press, moving, select } = await tabs();
  const [first, second, third] = order();
  const small = press(0);
  small.send("pointermove", 20, 0);
  small.send("pointerup", 0, 0);
  small.click();
  expect(select).toHaveBeenCalledOnce();
  const { send, click } = press(0);
  send("pointermove", 100);
  send("pointermove", 200, 0);
  send("pointerup", 200, 0);
  click();
  expect(moving()).toBe(false);
  expect(select).toHaveBeenCalledOnce();
  expect(order()).toEqual([second, third, first, "Audit"]);
});

it("moves only the tab pressed last when an earlier release was lost", async () => {
  const { order, press } = await tabs();
  const [first, second, third] = order();
  press(0);
  const { send } = press(1);
  send("pointermove", 100);
  send("pointerup", 100, 0);
  expect(order()).toEqual([first, third, second, "Audit"]);
});

it("ends a stuck move when the next press comes at once, and ignores a right click", async () => {
  const { order, press, moving, select, buttons } = await tabs();
  const [first, second, third] = order();
  for (const dx of [0, 100]) {
    const { send } = press(0);
    send("pointermove", dx);
    select.mockClear();
    // The release was lost, and WebKit reports the next press as a held move and its mousedown.
    const next = press(1, true);
    next.send("pointermove");
    next.mouse();
    expect(moving()).toBe(false);
    next.send("pointerup", 0, 0);
    next.click();
    expect(select).toHaveBeenCalledExactlyOnceWith(buttons[1], true);
    expect(order()).toEqual([first, second, third, "Audit"]);
  }
  const { send, mouse } = press(1);
  send("pointermove", 100);
  mouse(2);
  expect(moving()).toBe(true);
  send("pointerup", 100, 0);
  expect(order()).toEqual([first, third, second, "Audit"]);
});

it("moves a tab pressed again after its release was lost", async () => {
  const { order, press } = await tabs();
  const [first, second, third] = order();
  press(0);
  const { send } = press(0);
  send("pointermove", 200);
  send("pointerup", 200, 0);
  expect(order()).toEqual([second, third, first, "Audit"]);
});

it("ends a move whose release was lost on a press of any button", async () => {
  const { order, press } = await tabs();
  const before = order();
  const { send, mouse } = press(0);
  send("pointermove", 200);
  send("pointermove", 200, 0);
  send("pointermove", 200, 4);
  mouse(1);
  send("pointerup", 200, 0);
  expect(order()).toEqual(before);
});
