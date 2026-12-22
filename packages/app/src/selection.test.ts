import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lateSpinner } from "./appearance";
import { type Catalog, type Model, models } from "./models";

// The page runs here on stand-ins for the elements it reads and writes. The window, its focus
// and the host are the test's.
const kev: Model = {
  id: "kev",
  name: "Kev-4B",
  provider: "Kev",
  location: "local",
  disclosure: "none",
  credential: null,
  state: "available",
  downloadBytes: 123,
  defaults: {
    personal_disclosure: 0.1,
    organization_disclosure: 0.2,
    secret_disclosure: 0.3,
    action_danger: 0.4,
    insufficient_context: 0.5,
  },
};
const list = (patch: Partial<Model> = {}, revision?: string): Catalog => ({
  policy: "sql-v6",
  available: [{ ...kev, ...patch }],
  ...(revision && {
    selected: {
      model: "jev",
      revision,
      inUse: true,
      hasKey: true,
      thresholds: null,
      needsUpdate: false,
    },
  }),
});
type Host = (action: string) => object | Promise<object>;
type Stand = {
  isConnected: boolean;
  hidden: boolean;
  innerHTML: string;
  onclick: () => Promise<void> | void;
};
const none = () => {};
function later() {
  let resolve!: (value: Catalog) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Catalog>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function open(host: Host) {
  const focus = new Set<() => void>();
  const actions: string[] = [];
  let focused = true;
  vi.stubGlobal("window", {
    addEventListener: (_: string, listener: () => void) => focus.add(listener),
    __TAURI__: {
      core: {
        async invoke(_: string, { action }: { action: string }) {
          actions.push(action);
          if (action !== "models" && !focused) throw Error("not in front");
          return host(action);
        },
      },
    },
  });
  vi.stubGlobal("document", { querySelector: () => null, hasFocus: () => focused });
  const elements = new Map<string, Stand>();
  const row = { dataset: { open: kev.id }, focus: none, onclick: none };
  const main = {
    inert: false,
    firstElementChild: {},
    rendered: "",
    set innerHTML(html: string) {
      this.rendered = html;
      this.firstElementChild = {};
      for (const element of elements.values()) element.isConnected = false;
      elements.clear();
    },
    querySelector(selector: string) {
      if (selector === ".cancel" || selector.startsWith("input")) return null;
      const element = {
        isConnected: true,
        hidden: true,
        innerHTML: "",
        focus: none,
        after: none,
        onclick: none,
        replaceChildren: none,
        insertAdjacentHTML(_: string, html: string) {
          this.innerHTML += html;
        },
        querySelector() {
          return { remove: () => (this.innerHTML = "") };
        },
      };
      if (!elements.has(selector)) elements.set(selector, element);
      return elements.get(selector)!;
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-open]") return [row];
      return selector === ".meter" ? Array(5).fill({ style: { setProperty: none } }) : [];
    },
  };
  await models(main as unknown as HTMLElement, none, none, none, none);
  row.onclick();
  return {
    main,
    actions,
    saves: () => actions.filter((action) => action === "saveModel").length,
    click: (selector: string) => main.querySelector(selector)!.onclick(),
    leave() {
      focused = false;
    },
    async back() {
      focused = true;
      for (const listener of [...focus]) listener();
      focus.clear();
      await vi.advanceTimersByTimeAsync(1);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("finishes Use when the person comes back to the page after a cold check", async () => {
  const page = await open((action) =>
    action === "checkModel" ? list({ checking: true }) : list(),
  );
  expect(page.main.rendered).toMatch(/use" >Use Kev-4B/);
  await page.click(".use");
  page.leave();
  await vi.advanceTimersByTimeAsync(5000);
  // Nothing was sent from the background, nothing failed, and Use can be pressed again.
  expect(page.saves()).toBe(0);
  expect(page.main.querySelector(".failure")!.hidden).toBe(true);
  expect(page.main.rendered).toMatch(/use" >Use Kev-4B/);
  await page.back();
  expect(page.saves()).toBe(1);
  await page.back();
  expect(page.saves()).toBe(1);
});

it("reads the catalog again before it saves, so a choice made on an old revision is dropped", async () => {
  let revision = "old";
  const page = await open((action) => ({
    ...list(action === "checkModel" ? { checking: true } : {}),
    saved: [
      {
        model: kev.id,
        revision,
        hasKey: false,
        inUse: false,
        needsUpdate: false,
        thresholds: null,
      },
    ],
  }));
  await page.click(".use");
  page.leave();
  await vi.advanceTimersByTimeAsync(500);
  revision = "new";
  await page.back();
  expect(page.actions).toEqual(["models", "checkModel", "models", "models"]);
});

it("drops the pending choice when the person edits before the catalog is back", async () => {
  const pending = later();
  let slow = false;
  const page = await open((action) => {
    if (action === "checkModel") return list({ checking: true });
    return slow ? pending.promise : list();
  });
  await page.click(".use");
  page.leave();
  await vi.advanceTimersByTimeAsync(500);
  slow = true;
  await page.back();
  expect(page.actions).toEqual(["models", "checkModel", "models", "models"]);
  void page.click(".edit");
  await vi.advanceTimersByTimeAsync(1);
  expect(page.saves()).toBe(0);
  const editor = page.main.firstElementChild;
  pending.resolve(list());
  await vi.advanceTimersByTimeAsync(5000);
  expect(page.saves()).toBe(0);
  expect(page.main.firstElementChild).toBe(editor);
});

it("leaves Use for a second press when the selection or the page changed meanwhile", async () => {
  for (const change of ["selection", "files", "page"]) {
    let away = false;
    const page = await open((action) => {
      if (action === "checkModel") return list({ checking: true }, "one");
      if (!away || change === "page") return list({}, "one");
      return change === "files" ? list({ failed: true }, "one") : list({}, "two");
    });
    await page.click(".use");
    page.leave();
    await vi.advanceTimersByTimeAsync(5000);
    away = true;
    if (change === "page") page.click(".back");
    await page.back();
    expect(page.saves(), change).toBe(0);
    if (change === "selection") {
      await page.click(".use");
      await vi.advanceTimersByTimeAsync(5000);
      expect(page.saves()).toBe(1);
    }
  }
});

it("keeps the page disabled until a warm Use is saved", async () => {
  const save = later();
  const page = await open((action) => (action === "saveModel" ? save.promise : list()));
  const use = page.click(".use");
  await vi.advanceTimersByTimeAsync(1);
  expect(page.actions).toEqual(["models", "checkModel", "saveModel"]);
  expect(page.main.inert).toBe(true);
  save.resolve(list());
  await use;
  expect(page.main.inert).toBe(false);
});

it("does not draw a page that is gone when its save ends", async () => {
  for (const outcome of ["saved", "refused"]) {
    const save = later();
    const page = await open((action) => (action === "saveModel" ? save.promise : list()));
    const use = page.click(".use");
    await vi.advanceTimersByTimeAsync(1);
    // What a menu command does.
    page.main.innerHTML = "another page";
    if (outcome === "saved") save.resolve(list());
    else save.reject(Error());
    await use;
    expect(page.main.rendered, outcome).toBe("another page");
    expect(page.main.inert).toBe(false);
  }
});

it("does not use a model whose page was left during the check", async () => {
  const page = await open((action) =>
    action === "checkModel" ? list({ checking: true }) : list(),
  );
  await page.click(".use");
  page.click(".back");
  await vi.advanceTimersByTimeAsync(5000);
  expect(page.actions).toEqual(["models", "checkModel"]);
});

it("shows a failed start until another one is allowed, then the same choice again", async () => {
  let failed = true;
  const page = await open(() => ({
    ...list({ failed }),
    selected: {
      model: kev.id,
      revision: "one",
      inUse: true,
      hasKey: false,
      thresholds: null,
      needsUpdate: false,
    },
  }));
  expect(page.main.rendered).toContain("Unavailable");
  const drawn = page.main.firstElementChild;
  await vi.advanceTimersByTimeAsync(1500);
  expect(page.main.firstElementChild).toBe(drawn);
  failed = false;
  await vi.advanceTimersByTimeAsync(1500);
  for (const text of ["Ready", "In use", "Cutoffs"]) expect(page.main.rendered).toContain(text);
  expect(page.main.rendered).not.toContain("Unavailable");
});

it("marks a download being cancelled until it is gone or the cancel failed", async () => {
  let cancel = later();
  const page = await open((action) =>
    action === "cancelDownload" ? cancel.promise : list({ state: "download", received: 100 }),
  );
  const size = () => page.main.querySelector(".resource small")!.innerHTML;
  void page.click(".stop");
  // The progress still being read does not take the mark away.
  await vi.advanceTimersByTimeAsync(1000);
  expect(size()).toBe(lateSpinner);
  cancel.reject(Error());
  await vi.advanceTimersByTimeAsync(1);
  expect(size()).not.toContain(lateSpinner);
  expect(page.main.querySelector(".failure")!.hidden).toBe(false);
  cancel = later();
  void page.click(".stop");
  expect(size()).toContain(lateSpinner);
  cancel.resolve(list({ state: "download" }));
  await vi.advanceTimersByTimeAsync(1);
  expect(page.main.rendered).toContain("Download</button>");
  expect(size()).toBe("");
});

it("marks a saved key being tested until the answer", async () => {
  for (const connected of [true, false]) {
    const catalog = list({ location: "cloud", credential: "apiKey" }, "one");
    catalog.selected!.model = kev.id;
    const page = await open((action) =>
      action === "testModel"
        ? { token: "test" }
        : action === "modelStatus"
          ? { connected }
          : catalog,
    );
    const name = () => page.main.querySelector(".resource b")!.innerHTML;
    void page.click(".test");
    expect(name()).toBe(lateSpinner);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(name()).toBe("");
    expect(page.main.querySelector("[role=status]")!.innerHTML).toContain(
      connected ? "Connected" : "Connection failed",
    );
  }
});
