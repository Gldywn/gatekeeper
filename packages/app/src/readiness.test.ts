import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { follow, guardPresses, guardScreenClicks, latest, revealTogether } from "./readiness";

function region() {
  return {
    inert: false,
    ariaBusy: null,
    isConnected: true,
    append: vi.fn(),
  } as unknown as HTMLElement;
}

const remove = vi.fn();
const show = vi.fn();
const wait = (ms: number) =>
  new Promise<() => void>((resolve) => setTimeout(() => resolve(show), ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: () => ({ setAttribute: vi.fn(), remove }) });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 16));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps a mouse sequence on its first screen without blocking repeated keyboard clicks", () => {
  const main = Object.assign(new EventTarget(), { firstElementChild: {} });
  guardScreenClicks(main as HTMLElement);
  const save = vi.fn();
  const send = (type: string, detail: number) =>
    main.dispatchEvent(new CustomEvent(type, { detail, cancelable: true }));
  send("click", 1);
  main.firstElementChild = {};
  main.addEventListener("click", save);
  for (const type of ["mousedown", "click", "dblclick"]) expect(send(type, 2)).toBe(false);
  expect(send("click", 3)).toBe(false);
  expect(save).not.toHaveBeenCalled();
  send("click", 0);
  send("click", 0);
  expect(save).toHaveBeenCalledTimes(2);
  expect(send("click", 1)).toBe(true);
  expect(send("mousedown", 2)).toBe(true);
  expect(send("click", 2)).toBe(true);
});

type Control = { disabled?: boolean; gesture?: string; stop?: boolean };
function control({ disabled = false, gesture, stop }: Control = {}) {
  const node = {
    disabled,
    dataset: { gesture } as Record<string, string | undefined>,
    closest: () => node,
    matches: (selector: string) =>
      selector === ":disabled" ? node.disabled : selector !== "[data-stop]" || !!stop,
  };
  return node;
}

// Sends what WebKit would send, and tells whether the event reached the window's own handlers.
function presses() {
  const hear: Record<string, (event: unknown) => void> = {};
  const page = {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      hear[type] = listener;
    },
  };
  guardPresses(page as unknown as EventTarget);
  const send = (type: string, target: unknown, more: object = {}) => {
    const stopImmediatePropagation = vi.fn();
    const preventDefault = vi.fn();
    const event = { type, target, isTrusted: true, stopImmediatePropagation, preventDefault };
    hear[type]({ ...event, ...more });
    expect(preventDefault.mock.calls).toEqual(stopImmediatePropagation.mock.calls);
    return !preventDefault.mock.calls.length;
  };
  return {
    press: (target: unknown, detail = 1) => send("mousedown", target, { detail }),
    release: (target: unknown, detail = 1) => send("click", target, { detail }),
    // Enter clicks each time its keydown gets through, and Space when its keyup does.
    key: (target: unknown, { repeat = false, key = "Enter" } = {}) =>
      send("keydown", target, { key, repeat }),
    lift: (target: unknown, key = " ") => send("keyup", target, { key }),
    script: (target: unknown) => send("click", target, { isTrusted: false, detail: 1 }),
    leave: (target: unknown = page) => send("blur", target),
  };
}

it("lets each new press through, by mouse and by keyboard", () => {
  const { press, release, key, lift, script } = presses();
  for (let i = 0; i < 10; i++) {
    const approve = control({ gesture: `approve ${i}` });
    press(approve);
    expect(release(approve)).toBe(true);
  }
  for (let i = 0; i < 10; i++) {
    const approve = control({ gesture: `approve ${i}` });
    expect(key(approve)).toBe(true);
    expect(key(approve, { key: " " })).toBe(true);
    expect(lift(approve)).toBe(true);
  }
  expect(script(control())).toBe(true);
  // Text, rows of a grid and plain fields are none of its business.
  const plain = { closest: () => null };
  expect(release(plain)).toBe(true);
  expect(key(plain, { repeat: true })).toBe(true);
});

it("lets an assistive tool click without any press, before and after other gestures", () => {
  const { press, release, key } = presses();
  expect(release(control(), 0)).toBe(true);
  key({ closest: () => null });
  press(control());
  expect(release(control(), 0)).toBe(true);
});

it("drops a click whose press began on another request", () => {
  const { press, release } = presses();
  const [first, second] = [control({ gesture: "approve a" }), control({ gesture: "approve b" })];
  press(first);
  expect(release(second)).toBe(false);
  // The press is spent: only a new one decides.
  expect(release(second)).toBe(false);
  press(second);
  expect(release(second)).toBe(true);
});

it("drops a click when its control changed what it does during the press", () => {
  const { press, release } = presses();
  const auto = control({ gesture: '{"action":"autoMode","enabled":false}' });
  press(auto);
  auto.dataset.gesture = '{"action":"autoMode","enabled":true}';
  expect(release(auto)).toBe(false);
  press(auto);
  expect(release(auto)).toBe(true);
});

it("drops a click pressed on a disabled control, whether or not the press was reported", () => {
  const { press, release } = presses();
  const approve = control({ gesture: "approve", disabled: true });
  press(approve);
  approve.disabled = false;
  expect(release(approve)).toBe(false);
  press(approve);
  expect(release(approve)).toBe(true);
  expect(release(approve)).toBe(false);
});

it("treats a double click as one gesture", () => {
  const { press, release } = presses();
  const cancel = control();
  const revealed = control();
  press(cancel);
  expect(release(cancel)).toBe(true);
  press(revealed, 2);
  expect(release(revealed, 2)).toBe(false);
});

it("takes quick clicks at one spot as one gesture, whatever takes the place", () => {
  const { press, release } = presses();
  const passed = [1, 2, 3, 1].map((count) => {
    const button = control();
    press(button, count);
    return release(button, count);
  });
  expect(passed).toEqual([true, false, false, true]);
});

it("takes the second click that brings the window back as a new press", () => {
  const { press, release, leave } = presses();
  const button = control();
  // The window can open behind another app, and lose the focus later.
  press(button, 2);
  expect(release(button, 2)).toBe(true);
  leave();
  const row = control();
  press(row, 2);
  expect(release(row, 2)).toBe(true);
  // A control that loses the focus is not the window.
  leave(row);
  const next = control();
  press(next, 3);
  expect(release(next, 3)).toBe(false);
});

it("covers a label and the switch it names with one press", () => {
  const { press, release } = presses();
  const auto = control({ gesture: "off" });
  const label = { closest: () => ({ control: auto }) };
  // WebKit forwards the click with a count of 0. Other engines may keep the count.
  for (const count of [0, 1]) {
    press(label);
    expect(release(label)).toBe(true);
    expect(release(auto, count)).toBe(true);
  }
  expect(release(auto)).toBe(false);
  auto.dataset.gesture = "on";
  press(label, 2);
  expect(release(label, 2)).toBe(false);
});

it("keeps Stop at hand for a second press, but not for the release of Approve", () => {
  const { press, release } = presses();
  const approve = control({ gesture: "approve" });
  const stop = control({ stop: true });
  press(approve);
  expect(release(stop)).toBe(false);
  press(approve);
  expect(release(approve)).toBe(true);
  press(stop, 2);
  expect(release(stop, 2)).toBe(true);
});

it("never lets a held key act on what its first click brought up", () => {
  const { key, lift, press, release } = presses();
  const approve = control({ gesture: "confirm" });
  const run = control({ gesture: "run" });
  expect(key(approve)).toBe(true);
  expect(key(run, { repeat: true })).toBe(false);
  // A mouse press on the new control does not lend it to the key, nor loses its own click.
  press(run);
  expect(key(run, { repeat: true })).toBe(false);
  expect(release(run)).toBe(true);
  expect(key(run)).toBe(true);

  const auto = control({ gesture: "on" });
  expect(key(auto)).toBe(true);
  expect(key(auto, { repeat: true })).toBe(true);
  auto.dataset.gesture = "off";
  expect(key(auto, { repeat: true })).toBe(false);

  expect(key(approve, { key: " " })).toBe(true);
  expect(lift(run)).toBe(false);
});

it("keeps a click during which another key went down", () => {
  const { press, release, key } = presses();
  const reject = control();
  press(reject);
  key({ closest: () => null }, { key: "Shift" });
  expect(release(reject)).toBe(true);
  key(reject);
  key({ closest: () => null }, { key: "Shift" });
  expect(key(reject, { repeat: true })).toBe(true);
});

it("commits once without a loader when all parts arrive quickly", async () => {
  const panel = region();
  const result = revealTogether(panel, async () => {
    await Promise.all([wait(10), wait(150)]);
    return show;
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(show).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60);
  await result;
  expect(panel.append).not.toHaveBeenCalled();
  expect(show).toHaveBeenCalledTimes(1);
  expect(panel.inert).toBe(false);
  expect(panel.ariaBusy).toBeNull();
});

it("holds an already visible cover for its minimum and paints only the latest request", async () => {
  const panel = region();
  const stale = revealTogether(panel, () => wait(700));
  await vi.advanceTimersByTimeAsync(180);
  expect(panel.inert).toBe(true);
  expect(panel.ariaBusy).toBe("true");
  expect(panel.append).toHaveBeenCalledTimes(1);
  const latest = vi.fn();
  const current = revealTogether(panel, async () => latest);
  await vi.advanceTimersByTimeAsync(355);
  expect(latest).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await current).toBe(true);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  await vi.runAllTimersAsync();
  expect(await stale).toBe(false);
  expect(show).not.toHaveBeenCalled();
});

it("drops a stale failure, even if it is waiting for the visible indicator", async () => {
  const panel = region();
  const failed = revealTogether(panel, async () => {
    await wait(200);
    throw Error("previous connection");
  });
  await vi.advanceTimersByTimeAsync(250);
  const current = revealTogether(panel, async () => show);
  const both = expect(Promise.all([failed, current])).resolves.toEqual([false, true]);
  await vi.runAllTimersAsync();
  await both;
  expect(show).toHaveBeenCalledTimes(1);
});

it("does not paint over a replacement screen", async () => {
  const panel = region();
  const result = revealTogether(panel, () => wait(100));
  Object.assign(panel, { isConnected: false });
  await vi.runAllTimersAsync();
  expect(show).not.toHaveBeenCalled();
  expect(await result).toBe(false);
  expect(panel.inert).toBe(false);
});

it("restores a failed region and leaves a concurrent region alone", async () => {
  const panel = region();
  panel.inert = true;
  panel.ariaBusy = "false";
  const sidebar = region();
  const error = revealTogether(panel, async () => {
    await wait(600);
    throw Error("unavailable");
  });
  const slow = revealTogether(sidebar, () => wait(900));
  const failed = expect(error).rejects.toThrow("unavailable");
  await vi.advanceTimersByTimeAsync(600);
  await failed;
  expect(panel.inert).toBe(true);
  expect(panel.ariaBusy).toBe("false");
  expect(remove).toHaveBeenCalledTimes(1);
  expect(sidebar.inert).toBe(true);
  expect(show).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  await slow;
  expect(sidebar.inert).toBe(false);
  expect(show).toHaveBeenCalledTimes(1);
});

it("reads once more for what changed during a read, and never twice at once", async () => {
  const ends: ((fail?: boolean) => void)[] = [];
  const read = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        ends.push((fail) => (fail ? reject(Error()) : resolve()));
      }),
  );
  const refresh = latest(read);
  const idle = refresh();
  void refresh();
  void refresh();
  expect(read).toHaveBeenCalledTimes(1);
  // The failed read does not lose the change that came during it.
  ends[0](true);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  ends[1]();
  await idle;
  expect(read).toHaveBeenCalledTimes(2);
  void refresh();
  expect(read).toHaveBeenCalledTimes(3);
});

it("reads on its own clock when an event is lost", async () => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  let tell = () => {};
  const stopped = vi.fn();
  const listen = vi.fn(async (_: string, handler: () => void) => {
    tell = handler;
    return stopped;
  });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { __TAURI__: { event: { listen } } }));
  const read = vi.fn();
  const stop = follow(read);
  expect(listen).toHaveBeenCalledWith("changed", expect.any(Function));
  tell();
  expect(read).toHaveBeenCalledTimes(1);
  // No event comes any more.
  vi.advanceTimersByTime(2000);
  expect(read).toHaveBeenCalledTimes(2);
  // Nobody can see the window. It reads again as soon as somebody can.
  page.hidden = true;
  vi.advanceTimersByTime(10_000);
  tell();
  expect(read).toHaveBeenCalledTimes(2);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(read).toHaveBeenCalledTimes(3);
  stop();
  vi.advanceTimersByTime(10_000);
  page.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  expect(read).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
});

// A clock that asks whether something changed is what the host's event replaced. Before adding
// one here, write its reason beside it and in docs/ARCHITECTURE.md.
it("has one clock for the state", () => {
  const files = import.meta.glob<string>(["./*.ts", "!./*.test.ts", "!./proof.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  });
  const clocks = Object.entries(files).flatMap(([file, text]) =>
    Array(text.split("setInterval(").length - 1).fill(file),
  );
  expect(clocks.sort()).toEqual([
    "./modes.ts", // The countdown to the next check, for whoever reads it.
    "./readiness.ts", // The state, in case an event got lost.
    "./review.ts", // The time left to each request.
    "./update.ts", // An update waits until nobody is typing.
  ]);
});
