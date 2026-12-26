import { expect, it, vi } from "vitest";
import {
  allowSetup,
  causes,
  installUpdate,
  locator,
  type Screen,
  type Ui,
  updater,
  screen as windowScreen,
} from "./update";

const declining = [
  "Install and restart?",
  "Agent sessions will end.",
  "Pending requests will be declined.",
];

function fake(replies: unknown[], answers: boolean[] = [], snapshots: unknown[] = [[]]) {
  const calls: string[] = [];
  const ui: Ui = {
    async shell(body) {
      const { action, confirmed } = body as { action: string; confirmed?: boolean };
      calls.push(action === "installUpdate" ? `installUpdate:${confirmed}` : action);
      const reply = action === "accesses" ? snapshots.shift() : replies.shift();
      if (reply instanceof Error) throw reply;
      return action === "accesses" ? { reviews: reply, ready: [] } : reply;
    },
    async ask(heading, body) {
      calls.push(typeof heading === "string" ? heading : heading.html, ...[body].flat());
      return answers.shift() ?? false;
    },
    updating() {
      calls.push("updating");
      return () => calls.push("hidden");
    },
    async failed(cause) {
      calls.push(`failed: ${causes[cause]}`);
      return answers.shift() ?? false;
    },
  };
  return { ui, calls };
}

it("installs at once under the progress shield when nothing holds the restart", async () => {
  const { ui, calls } = fake([true]);
  await installUpdate(ui);
  expect(calls).toEqual(["accesses", "updating", "installUpdate:false"]);
});

it("asks before declining requests already pending", async () => {
  const kept = fake([true], [false], [[{ startedAt: null }]]);
  await installUpdate(kept.ui);
  expect(kept.calls).toEqual(["accesses", ...declining]);
  const declined = fake([true], [true], [[{ startedAt: null }]]);
  await installUpdate(declined.ui);
  expect(declined.calls).toEqual(["accesses", ...declining, "updating", "installUpdate:true"]);
  const started = fake([true], [], [[{ startedAt: 1 }]]);
  await installUpdate(started.ui);
  expect(started.calls).toEqual(["accesses", "updating", "installUpdate:false"]);
});

it("asks when a request arrives during the download, and keeps it on Cancel", async () => {
  const kept = fake([{ pending: 1 }], [false]);
  await installUpdate(kept.ui);
  expect(kept.calls).toEqual([
    "accesses",
    "updating",
    "installUpdate:false",
    "hidden",
    ...declining,
  ]);
  const declined = fake([{ pending: 1 }, true], [true]);
  await installUpdate(declined.ui);
  expect(declined.calls.slice(-2)).toEqual(["updating", "installUpdate:true"]);
  expect(declined.calls.filter((c) => c.startsWith("installUpdate"))).toEqual([
    "installUpdate:false",
    "installUpdate:true",
  ]);
});

it("keeps screen 48 when a read runs, even one that starts before the confirmation", async () => {
  const wait = [
    "A query is running on Billing",
    "Wait for it to finish before restarting Gatekeeper.",
  ];
  const running = fake([{ running: "Billing" }]);
  await installUpdate(running.ui);
  expect(running.calls).toEqual(["accesses", "updating", "installUpdate:false", "hidden", ...wait]);
  const known = fake([{ running: "Sales <EU>", tag: { id: "test", name: "Prod", color: "Sky" } }]);
  await installUpdate(known.ui);
  expect(known.calls.at(-2)).toContain('data-color="Sky"');
  expect(known.calls.at(-2)).toContain("Sales &lt;EU&gt;");
  const late = fake([{ pending: 1 }, { running: "Billing" }], [true]);
  await installUpdate(late.ui);
  expect(late.calls.slice(-5)).toEqual(["updating", "installUpdate:true", "hidden", ...wait]);
});

it("names the step that failed and tries again on request", async () => {
  expect(causes).toEqual({
    download: "The update couldn’t be downloaded.",
    signature: "The update couldn’t be verified.",
    install: "The update couldn’t be installed.",
  });
  for (const cause of ["download", "signature", "install"] as const) {
    const { ui, calls } = fake([{ failed: cause }]);
    await installUpdate(ui);
    expect(calls.slice(-2)).toEqual(["hidden", `failed: ${causes[cause]}`]);
  }
  const unreachable = fake([new Error()]);
  await installUpdate(unreachable.ui);
  expect(unreachable.calls.at(-1)).toBe(`failed: ${causes.install}`);
  const retried = fake([{ failed: "download" }, true], [true], [[], []]);
  await installUpdate(retried.ui);
  expect(retried.calls.filter((c) => c.startsWith("installUpdate"))).toHaveLength(2);
});

it("shows the failure when the queue cannot be read, and installs nothing on that try", async () => {
  const closed = fake([true], [false], [new Error()]);
  await installUpdate(closed.ui);
  expect(closed.calls).toEqual(["accesses", `failed: ${causes.install}`]);
  const retried = fake([true], [true], [new Error(), []]);
  await installUpdate(retried.ui);
  expect(retried.calls).toEqual([
    "accesses",
    `failed: ${causes.install}`,
    "accesses",
    "updating",
    "installUpdate:false",
  ]);
});

function screenFor(offers: unknown[], checks: unknown[] = [], stops: unknown[] = []) {
  const calls: string[] = [];
  const ids: string[] = [];
  let busy = false;
  let free: (() => void) | undefined;
  const pending: ((value: unknown) => void)[] = [];
  const screen: Screen = {
    async shell(body) {
      const { action, id } = body as { action: string; id?: string };
      calls.push(action);
      if (id) ids.push(id);
      const replies = { cancelUpdate: stops, updateOffer: offers }[action] ?? checks;
      const reply = replies.shift() ?? (action === "updateOffer" ? false : undefined);
      return reply === "deferred" ? new Promise((resolve) => pending.push(resolve)) : reply;
    },
    busy: () => busy,
    checking(cancel) {
      calls.push("checking");
      view.cancel = cancel;
      return () => calls.push("hidden");
    },
    whenFree: (then) => {
      calls.push("waiting");
      free = then;
    },
    async offer() {
      calls.push("offer");
    },
    async current() {
      calls.push("current");
    },
    async failed() {
      calls.push("failed");
      return false;
    },
    async misplaced() {
      calls.push("misplaced");
    },
  };
  const view = {
    cancel: () => false,
    ids,
    calls,
    screen,
    setBusy: (value: boolean) => {
      busy = value;
    },
    release: () => {
      const then = free;
      free = undefined;
      then?.();
    },
    answer: (value: unknown) => pending.shift()?.(value),
  };
  return view;
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

it("keeps quick checks quiet and ignores a late offer after Cancel", async () => {
  vi.useFakeTimers();
  try {
    const view = screenFor([true], ["deferred", "current"]);
    const updates = updater(view.screen);
    const check = updates.check();
    await vi.advanceTimersByTimeAsync(159);
    expect(view.calls).toEqual(["checkUpdate"]);
    await vi.advanceTimersByTimeAsync(1);
    view.cancel();
    await check;
    await updates.check();
    view.answer("available");
    await vi.runAllTimersAsync();
    expect(view.calls).toEqual([
      "checkUpdate",
      "checking",
      "cancelUpdate",
      "hidden",
      "checkUpdate",
      "current",
    ]);
    const [first, stopped, next] = view.ids;
    expect(stopped).toBe(first);
    expect(next).not.toBe(first);
  } finally {
    vi.useRealTimers();
  }
});

it("shows an automatic offer that a manual check has already asked for, even after Cancel", async () => {
  vi.useFakeTimers();
  try {
    const view = screenFor(["deferred"], ["deferred"]);
    const updates = updater(view.screen);
    const check = updates.check();
    await vi.advanceTimersByTimeAsync(160);
    // The daily check ends first, and its offer waits for the dialog to close.
    view.setBusy(true);
    await updates.present();
    view.answer("available");
    await vi.advanceTimersByTimeAsync(0);
    view.cancel();
    view.answer(true);
    await check;
    view.setBusy(false);
    view.release();
    await vi.runAllTimersAsync();
    expect(view.calls).toEqual([
      "checkUpdate",
      "checking",
      "waiting",
      "updateOffer",
      "hidden",
      "offer",
      "updateOffer",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the dialog through Cancel and Escape once the update is found", async () => {
  vi.useFakeTimers();
  const dialog = {
    setAttribute() {},
    querySelector: () => ({}),
    classList: { add: vi.fn(), contains: () => false },
    addEventListener: vi.fn(),
    showModal() {},
    close: vi.fn(),
    remove() {},
  } as unknown as HTMLDialogElement;
  vi.stubGlobal("document", {
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => dialog,
    body: { append() {} },
  });
  // The browser closes the dialog on both, unless the page prevents it.
  const closes = (type: "oncancel" | "onsubmit") => {
    let closed = true;
    const event = { preventDefault: () => (closed = false) };
    (dialog[type] as (event: unknown) => void)(event);
    return closed;
  };
  try {
    const view = screenFor(["deferred"], ["deferred", "deferred"]);
    const { checking } = windowScreen({} as HTMLElement, "1.0.0");
    const updates = updater({ ...view.screen, checking });
    // No automatic check is involved.
    const found = updates.check();
    await vi.advanceTimersByTimeAsync(160);
    view.answer("available");
    await vi.advanceTimersByTimeAsync(0);
    expect([closes("onsubmit"), closes("oncancel")]).toEqual([false, false]);
    expect(dialog.close).not.toHaveBeenCalled();
    view.answer(true);
    await found;
    expect(dialog.close).toHaveBeenCalledOnce();
    expect(view.calls).toEqual(["checkUpdate", "updateOffer", "offer"]);
    const stopped = updates.check();
    await vi.advanceTimersByTimeAsync(160);
    expect(closes("oncancel")).toBe(true);
    await stopped;
    expect(view.calls.slice(3)).toEqual(["checkUpdate", "cancelUpdate"]);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("starts the next check only once the host has stopped the cancelled one", async () => {
  vi.useFakeTimers();
  try {
    const view = screenFor([], ["deferred", "current"], ["deferred"]);
    const updates = updater(view.screen);
    const first = updates.check();
    await vi.advanceTimersByTimeAsync(160);
    view.cancel();
    await first;
    const next = updates.check();
    await vi.advanceTimersByTimeAsync(1000);
    const stopped = ["checkUpdate", "checking", "cancelUpdate", "hidden"];
    expect(view.calls).toEqual(stopped);
    // The cancelled check answers, then its cancellation.
    view.answer("failed");
    view.answer(true);
    await next;
    expect(view.calls).toEqual([...stopped, "checkUpdate", "current"]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the check visible until the host hands over the offer", async () => {
  vi.useFakeTimers();
  try {
    const view = screenFor([true], ["deferred"]);
    const check = updater(view.screen).check();
    await vi.advanceTimersByTimeAsync(160);
    view.answer("available");
    await check;
    expect(view.calls).toEqual(["checkUpdate", "checking", "updateOffer", "hidden", "offer"]);
  } finally {
    vi.useRealTimers();
  }
});

it("shows each automatic offer once, at launch or from the daily check", async () => {
  const view = screenFor([true, false]);
  const updates = updater(view.screen);
  await updates.present();
  await updates.present();
  expect(view.calls).toEqual(["updateOffer", "offer", "updateOffer"]);
});

it("keeps an offer in the native host while the window is busy", async () => {
  const view = screenFor([true]);
  const updates = updater(view.screen);
  view.setBusy(true);
  await updates.present();
  await updates.present();
  expect(view.calls).toEqual(["waiting"]);
  view.setBusy(false);
  view.release();
  await settle();
  expect(view.calls).toEqual(["waiting", "updateOffer", "offer"]);
});

it("runs one manual check however often the menu is chosen", async () => {
  const view = screenFor([], ["deferred"]);
  const updates = updater(view.screen);
  const first = updates.check();
  const second = updates.check();
  view.answer("current");
  await Promise.all([first, second]);
  expect(view.calls).toEqual(["checkUpdate", "current"]);
});

it("offers a manually found update only once the editor is closed, in either order", async () => {
  const before = screenFor([true], ["available"]);
  before.setBusy(true);
  await updater(before.screen).check();
  expect(before.calls).toEqual(["checkUpdate", "waiting"]);
  before.setBusy(false);
  before.release();
  await settle();
  expect(before.calls.slice(-2)).toEqual(["updateOffer", "offer"]);
  const during = screenFor([true], ["deferred"]);
  const check = updater(during.screen).check();
  during.setBusy(true);
  during.answer("available");
  await check;
  expect(during.calls).toEqual(["checkUpdate", "waiting"]);
  during.setBusy(false);
  during.release();
  await settle();
  expect(during.calls.slice(-2)).toEqual(["updateOffer", "offer"]);
});

it("finds the update again with a manual check after Later", async () => {
  const view = screenFor([true, true], ["available"]);
  const updates = updater(view.screen);
  await updates.present();
  await updates.check();
  expect(view.calls).toEqual(["updateOffer", "offer", "checkUpdate", "updateOffer", "offer"]);
});

it("explains the location instead of opening Connect an agent from a disk image", async () => {
  const shown: string[] = [];
  const explain = async () => void shown.push("Finish installing Gatekeeper");
  expect(await allowSetup(async () => true, explain)).toBe(false);
  expect(shown).toEqual(["Finish installing Gatekeeper"]);
  expect(await allowSetup(async () => false, explain)).toBe(true);
  expect(shown).toHaveLength(1);
});

it("asks for the location again after a failed read, and opens no setup on either attempt", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let reads = 0;
  const where = locator(async () => {
    reads++;
    if (reads === 1) throw Error("closed");
    return { misplaced: true };
  });
  const shown: string[] = [];
  const explain = async () => void shown.push("Finish installing Gatekeeper");
  expect(await allowSetup(where, explain)).toBe(false);
  expect(shown).toEqual([]);
  expect(error).toHaveBeenCalledOnce();
  expect(await allowSetup(where, explain)).toBe(false);
  expect(shown).toEqual(["Finish installing Gatekeeper"]);
  expect(await allowSetup(where, explain)).toBe(false);
  expect(reads).toBe(2);
  error.mockRestore();
});
