import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lateSpinner } from "./appearance";
import { type Catalog, type Model, models } from "./models";
import * as profile from "./profile";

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
    identity: 0.1,
    company: 0.2,
    secret: 0.3,
    money: 0.4,
    unknown: 0.5,
  },
};
const list = (patch: Partial<Model> = {}, revision?: string): Catalog => ({
  policy: "sql-v8",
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
type Host = (action: string, args: object) => object | Promise<object>;
type Stand = {
  isConnected: boolean;
  hidden: boolean;
  innerHTML: string;
  textContent: string;
  value: string;
  onkeydown: (event: Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">) => void;
  oninput: () => void;
  onclick: (event: Pick<MouseEvent, "detail">) => Promise<void> | void;
};
const none = () => {};
function later<T = Catalog>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function open(host: Host, ids = [kev.id]) {
  const focus = new Set<() => void>();
  const actions: string[] = [];
  let focused = true;
  vi.stubGlobal("window", {
    addEventListener: (_: string, listener: () => void) => focus.add(listener),
    __TAURI__: {
      core: {
        async invoke(_: string, args: { action: string }) {
          const { action } = args;
          actions.push(action);
          if (action !== "models" && action !== "modelStatus" && !focused)
            throw Error("not in front");
          return host(action, args);
        },
      },
    },
  });
  vi.stubGlobal("document", { querySelector: () => null, hasFocus: () => focused });
  const elements = new Map<string, Stand>();
  const rows = ids.map((id) => ({ dataset: { open: id }, focus: none, onclick: none }));
  let active = "";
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
      if (selector === ".cancel" && !this.rendered.includes("plain cancel")) return null;
      if (selector.startsWith("input") && !this.rendered.includes('type="password"')) return null;
      const element = {
        isConnected: true,
        hidden: true,
        innerHTML: "",
        dataset: {},
        value: "",
        textContent: "",
        focus: () => {
          if (!main.inert) active = selector;
        },
        setAttribute: none,
        removeAttribute: none,
        onkeydown: none,
        oninput: none,
        after: none,
        onclick: none,
        replaceChildren() {
          this.innerHTML = this.textContent = "";
        },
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
      if (selector === "[data-open]") return rows;
      return selector === ".meter" ? Array(5).fill({ style: { setProperty: none } }) : [];
    },
  };
  await models(main as unknown as HTMLElement, none, none, none, none);
  rows[0].onclick();
  return {
    main,
    actions,
    active: () => active,
    choose: (index: number) => rows[index].onclick(),
    paste(value: string) {
      const field = main.querySelector('input[type="password"]')!;
      field.value = value;
      field.oninput();
    },
    saves: () => actions.filter((action) => action === "saveModel").length,
    click: (selector: string, detail = 1) => main.querySelector(selector)!.onclick({ detail }),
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
  vi.restoreAllMocks();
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

const providers = ["gemini-decision-2", "jev-1.16.0"];
const cloud: Catalog = {
  policy: "test",
  available: providers.map((id) => ({
    ...kev,
    id,
    name: id,
    location: "cloud",
    credential: "apiKey",
  })),
};
const configured = {
  ...cloud,
  saved: [
    {
      model: providers[0],
      inUse: false,
      revision: "saved",
      hasKey: true,
      thresholds: null,
      needsUpdate: false,
    },
  ],
};

const activated = { ...cloud, selected: { ...configured.saved[0], inUse: true } };

it.each([true, false])(
  "keeps the key and cutoffs when turning off the model (Auto mode enabled: %s)",
  async (automatic) => {
    const confirm = vi.spyOn(profile, "confirmChange").mockResolvedValue(false);
    const thresholds = { ...kev.defaults!, money: 0.73 };
    const selected = { ...activated.selected, thresholds };
    const writes: object[] = [];
    const page = await open((action, args) => {
      if (action === "models")
        return { ...cloud, selected, automatic: automatic ? ["second"] : [] };
      writes.push(args);
      if (writes.length === 2) return { ...cloud, selected };
      return { ...cloud, selected: { ...selected, revision: "off", inUse: false } };
    }, providers);
    if (automatic) {
      await page.click(".off");
      expect(writes).toHaveLength(0);
      confirm.mockClear().mockResolvedValue(true);
    }
    await page.click(".off");
    expect(confirm).toHaveBeenCalledTimes(automatic ? 1 : 0);
    expect(writes).toEqual([
      {
        action: "saveModel",
        model: providers[0],
        policy: "test",
        revision: "saved",
        activate: false,
        thresholds,
      },
    ]);
    expect(page.main.rendered).toContain("Saved in Keychain");
    expect(page.main.rendered).toContain("73%");
    expect(page.main.rendered).toContain(`Use ${providers[0]}`);
    await page.click(".use");
    expect(page.main.rendered).toContain("In use");
    expect(writes[1]).toMatchObject({ activate: true, revision: "off", thresholds });
    expect(confirm).toHaveBeenCalledTimes(automatic ? 1 : 0);
  },
);

it("ignores a late Auto mode check after leaving the model page", async () => {
  const pending = later();
  let catalog: Catalog | Promise<Catalog> = activated;
  const page = await open(() => catalog, providers);
  catalog = pending.promise;
  const off = page.click(".off");
  await page.click(".back");
  pending.resolve(activated);
  await off;
  expect(page.saves()).toBe(0);
});

it.each([true, false])(
  "warns about Auto mode on key deletion only when in use (%s)",
  async (inUse) => {
    const confirm = vi.spyOn(profile, "confirmChange").mockResolvedValue(false);
    const page = await open(() => (inUse ? activated : configured), providers);
    await page.click(".delete");
    expect(String(confirm.mock.calls[0][1]).includes("Auto mode")).toBe(inUse);
  },
);

it("tests and saves a draft on return to the foreground, leaving Use to the person", async () => {
  const key = crypto.randomUUID();
  const requests: object[] = [];
  const page = await open((action, args) => {
    requests.push(args);
    if (action === "testModel") return { token: "sample" };
    if (action === "modelStatus") return { connected: true };
    return action === "saveModel" ? configured : cloud;
  }, providers);
  expect(page.active()).toBe('input[type="password"]');
  await page.click(".get-key");
  expect(requests.at(-1)).toEqual({ action: "openModelKeys", model: providers[0] });
  await page.click(".get-key", 2);
  expect(page.actions.filter((action) => action === "openModelKeys")).toHaveLength(1);
  page.paste(`  ${key} `);
  void page.click(".test");
  expect(requests.at(-1)).toMatchObject({ action: "testModel", key, model: providers[0] });
  page.leave();
  await vi.advanceTimersByTimeAsync(200);
  expect(page.saves()).toBe(0);
  await page.back();
  expect(page.saves()).toBe(1);
  expect(requests.at(-1)).toMatchObject({
    action: "saveModel",
    key,
    model: providers[0],
    activate: false,
  });
  expect(page.main.querySelector("[role=status]")!.innerHTML).toContain("Connected");
  expect(page.active()).toBe(".use");
  const preventDefault = vi.fn();
  page.main.querySelector(".use")!.onkeydown({ key: "Enter", repeat: true, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(page.main.rendered).not.toContain(key);
  await page.click(".use");
  expect(requests.at(-1)).toMatchObject({
    action: "saveModel",
    key: undefined,
    revision: "saved",
    activate: true,
  });
});

it("retries a failed write only for the tested draft", async () => {
  const page = await open((action) => {
    if (action === "testModel") return { token: "sample" };
    if (action === "modelStatus") return { connected: true };
    if (action === "saveModel") throw Error();
    return cloud;
  }, providers);
  page.paste(crypto.randomUUID());
  void page.click(".test");
  await vi.advanceTimersByTimeAsync(200);
  const button = page.main.querySelector(".test")!;
  expect(button.textContent).toBe("Save key");
  expect(button).toHaveProperty("dataset.gesture", JSON.stringify({ action: "saveModel" }));
  await page.click(".test");
  expect(page.saves()).toBe(2);
  page.paste(crypto.randomUUID());
  expect(button).not.toHaveProperty("dataset.gesture");
  void page.click(".test");
  expect(page.actions.at(-1)).toBe("testModel");
  expect(page.saves()).toBe(2);
});

it.each([
  ["refused", false],
  ["unreachable", false],
  ["unknown", false],
  ["unexpected", false],
  ["refused", true],
] as const)(
  "keeps the previous key after a %s replacement failure and preserves activation (%s)",
  async (reason, inUse) => {
    let accepted = false;
    const writes: object[] = [];
    const page = await open((action, args) => {
      if (action === "testModel") return { token: "sample" };
      if (action === "modelStatus") return { connected: accepted, reason };
      if (action === "saveModel") writes.push(args);
      return inUse ? activated : configured;
    }, providers);
    await page.click(".replace");
    const key = crypto.randomUUID();
    page.paste(key);
    void page.click(".test");
    await vi.advanceTimersByTimeAsync(200);
    expect(writes).toHaveLength(0);
    expect(page.main.querySelector('input[type="password"]')!.value).toBe(
      reason === "refused" ? "" : key,
    );
    expect(page.main.querySelector("#key-error")!.textContent).toBe(
      reason === "refused"
        ? "Please enter a valid API key."
        : reason === "unreachable"
          ? "Can’t connect. Check your internet connection and try again."
          : "Connection failed. Try again.",
    );
    accepted = true;
    const next = crypto.randomUUID();
    page.paste(next);
    void page.click(".test");
    await vi.advanceTimersByTimeAsync(200);
    expect(writes).toEqual([
      expect.objectContaining({
        model: providers[0],
        revision: "saved",
        key: next,
        activate: inUse,
      }),
    ]);
    expect(page.active()).toBe(inUse ? ".replace" : ".use");
  },
);

it.each(["edit", "close", "switch", "background"])(
  "ignores a successful test after %s",
  async (change) => {
    const pending = later<{ connected: boolean }>();
    const page = await open((action) => {
      if (action === "testModel") return { token: "sample" };
      return action === "modelStatus" ? pending.promise : cloud;
    }, providers);
    page.paste(crypto.randomUUID());
    void page.click(".test");
    await vi.advanceTimersByTimeAsync(200);
    expect(page.actions.at(-1)).toBe("modelStatus");
    if (change === "background") {
      page.leave();
      pending.resolve({ connected: true });
      await vi.advanceTimersByTimeAsync(1);
    }
    if (change === "switch") {
      await page.click(".back");
      page.choose(1);
    } else if (change === "close") page.main.innerHTML = "closed";
    else page.paste(crypto.randomUUID());
    const current = page.main.firstElementChild;
    pending.resolve({ connected: true });
    await page.back();
    expect(page.saves()).toBe(0);
    expect(page.main.firstElementChild).toBe(current);
  },
);

it("marks a saved key being tested until the answer", async () => {
  for (const connected of [true, false]) {
    const catalog = list({ location: "cloud", credential: "apiKey" }, "one");
    catalog.selected!.model = kev.id;
    const page = await open((action) =>
      action === "testModel"
        ? { token: "test" }
        : action === "modelStatus"
          ? { connected, reason: connected ? undefined : "unreachable" }
          : catalog,
    );
    const name = () => page.main.querySelector(".resource b")!.innerHTML;
    void page.click(".test");
    expect(name()).toBe(lateSpinner);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(name()).toBe("");
    expect(page.main.querySelector("[role=status]")!.innerHTML).toMatch(
      connected ? /Connected$/ : /Connection failed$/,
    );
  }
});
