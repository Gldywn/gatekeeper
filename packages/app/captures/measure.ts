// Times what a person does in the window, in the engine that draws it. The host is the fixture
// one and answers at once, so these numbers hold the window's own work and none of the host's.
import type { check } from "./rules";

type Sample = { script: number; layout: number; painted: number; gap: number };
type Args = { action: string };

const params = new URLSearchParams(location.search);
const number = (name: string, fallback: number) => Number(params.get(name) ?? fallback);
const runs = number("runs", 8);
const results: Record<string, Sample[]> = {};
const extra: Record<string, unknown> = {};
const probes: number[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
// The task after a frame callback runs once that frame's style, layout and paint are done.
async function painted() {
  await frame();
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => resolve();
    port2.postMessage(0);
  });
  return performance.now();
}
const one = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (e) => e.checkVisibility() && !e.matches(":disabled") && !e.closest("[inert]"),
  );
async function find(selector: string) {
  for (let i = 0; i < 400; i++) {
    const node = one(selector);
    if (node && !document.querySelector(".loading-cover")) return node;
    await sleep(20);
  }
  throw Error(`Missing ${selector}`);
}
async function click(selector: string) {
  const node = await find(selector);
  return () => node.click();
}

// One fixed piece of work, timed all along the run: it only moves when the machine is busy.
function probe() {
  const start = performance.now();
  let x = 1;
  for (let i = 0; i < 6e6; i++) x = (x * 16807) % 2147483647;
  if (!x) throw Error();
  probes.push(performance.now() - start);
}

// `script` ends when the handler returns, `layout` adds the style and layout it asked for,
// `painted` ends with the first frame that shows a new `target`, and `gap` is the longest time
// between two frames in the 250 ms after the press.
async function press(name: string, act: () => void, target: string | (() => boolean)) {
  await sleep(60);
  const old = typeof target === "string" ? one(target) : undefined;
  const ready =
    typeof target === "string"
      ? () => {
          const node = one(target);
          return !!node && node !== old;
        }
      : target;
  let last = await frame();
  const sample = { script: 0, layout: 0, painted: 0, gap: 0 };
  let watching = true;
  const watch = (now: number) => {
    // A frame asked for before the end can come after it, once the next work has begun.
    if (!watching) return;
    sample.gap = Math.max(sample.gap, now - last);
    last = now;
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  const start = performance.now();
  act();
  sample.script = performance.now() - start;
  void document.body.offsetHeight;
  sample.layout = performance.now() - start;
  for (;;) {
    const shown = ready();
    sample.painted = (await painted()) - start;
    if (shown) break;
    if (sample.painted > 8000) throw Error(`${name} never showed`);
  }
  await sleep(Math.max(0, 250 - sample.painted));
  watching = false;
  results[name] ??= [];
  results[name].push(sample);
}

// Compare the actual rows outside the timed interval, including those in the hidden tab.
async function selectRow(name: string, selector: string, target: string) {
  const row = await find(selector);
  const rows = document.querySelectorAll("#listQueue [data-row], #listAudit [data-row]");
  await press(name, () => row.click(), target);
  if (row.getAttribute("aria-current") !== "true" || [...rows].some((r) => !r.isConnected))
    throw Error(`${name} did not select the row in place`);
}

function intercept(answer: (args: Args, next: () => Promise<unknown>) => Promise<unknown>) {
  const { core } = window.__TAURI__;
  const invoke = core.invoke.bind(core);
  core.invoke = (command, args) => answer(args as Args, () => invoke(command, args));
}

const gone = (selector: string) => () => !document.querySelector(selector);

const suites: Record<string, () => Promise<void>> = {
  // A fresh page is one sample, so the plan names this suite as often as it needs.
  async start() {
    extra.visible = await painted();
    const { wasmBytes } = await import("../../sql/src/pg/wasm");
    // The decode and the compilation the window waits for, each on its own.
    const text = btoa(Array.from(wasmBytes, (b) => String.fromCharCode(b)).join(""));
    let start = performance.now();
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    extra.decode = performance.now() - start;
    start = performance.now();
    await WebAssembly.compile(bytes);
    extra.compile = performance.now() - start;
  },
  async navigate() {
    for (let i = 0; i < runs; i++) {
      probe();
      const sheet = ".sheet-host";
      await press("Open Settings", await click(".app-settings"), `${sheet} .servicebox`);
      await press("Settings to Agents", await click(`${sheet} .agents`), `${sheet} .roster`);
      await press("Agents to Settings", await click(`${sheet} .service`), `${sheet} .servicebox`);
      await press("Close Settings", await click(`${sheet} .close`), gone(sheet));
      await press("Queue to Audit Trail", await click("[aria-controls=listAudit]"), "#listAudit");
      await press("Audit Trail to Queue", await click("[aria-controls=listQueue]"), "#listQueue");
      const other = '#listQueue .ix-row.pend[aria-current="false"]';
      await press("Open a request", await click(other), "#queue .card");
      await press("Next request", await click(other), "#queue .card");
      await press("Close a request", await click("#queue .pane-close"), ".pane-empty-host");
      const elsewhere = '.cells button:not(.plain, [aria-current="true"])';
      await press("Leave a connection", await click(elsewhere), "#listQueue");
      await press("Change connection", await click(elsewhere), "#listQueue .ix-row.pend");
      await sleep(300);
    }
  },
  async result() {
    for (let i = 0; i < runs; i++) {
      probe();
      const rows = `${number("rows", 10_000)} rows`;
      const open = i ? "Open a result" : "Open the first result";
      await press(`${open}, ${rows}`, await click(".ix-row.done"), "#detail .tabulator-row");
      const overlay = ".results-overlay[open]";
      await press(`Enlarge, ${rows}`, await click("[data-result-zoom]"), overlay);
      await press(`Reduce, ${rows}`, await click(`${overlay} [data-results-close]`), gone(overlay));
      const text = () => document.querySelector(".tabulator-row")?.textContent;
      const before = text();
      const next = await click('.tabulator-page[data-page="next"]');
      await press(`Next page, ${rows}`, next, () => text() !== before);
      const close = await click(".request-title .pane-close");
      await press(`Close, ${rows}`, close, ".pane-empty-host");
    }
  },
  async tables() {
    const total = `${number("tables", 300)} tables`;
    for (let i = 0; i < runs; i++) {
      probe();
      (await click(".app-settings"))();
      await press(
        "Settings to Permissions",
        await click(".sheet-host .permissions"),
        ".permissions.catalog",
      );
      const row = await click(".permissions.catalog section .bunch button");
      await press(`Open, ${total}`, row, ".database-table");
      const input = (await find(".tools input")) as HTMLInputElement;
      const type = (value: string) => () => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      await press(`Search one letter, ${total}`, type("a"), ".database-table");
      await press(`Search a word, ${total}`, type("invoices_2020"), ".database-table");
      await press(`Clear the search, ${total}`, type(""), ".database-table");
      await press(`Open a table, ${total}`, await click(".database-table"), ".catalog.columns");
      await press(`Back, ${total}`, await click(".sheet-host .back"), ".database-table");
      (await click(".sheet-host .close"))();
      await sleep(100);
    }
  },
  // The Audit Trail with every page loaded, as it opens and then with every day unfolded.
  async trail() {
    const total = number("history", 0);
    (await click("[aria-controls=listAudit]"))();
    await find("#listAudit .act-day");
    const start = performance.now();
    for (let more = one("[data-act-older]"); more; more = one("[data-act-older]")) {
      more.click();
      await sleep(0);
    }
    extra.loading = performance.now() - start;
    for (const state of ["folded", "unfolded"]) {
      if (state === "unfolded")
        for (const head of document.querySelectorAll<HTMLElement>(
          "#listAudit [aria-expanded=false]",
        ))
          head.click();
      extra[state] = document.querySelectorAll("#listAudit .ix-row").length;
      for (let i = 0; i < runs; i++) {
        probe();
        const at = `${total} entries ${state}`;
        await selectRow(
          `Open an entry, ${at}`,
          '#listAudit .ix-row[aria-current="false"]',
          "#detail > *",
        );
        const queue = await click("[aria-controls=listQueue]");
        await press(`Audit Trail to Queue, ${at}`, queue, "#listQueue");
        const audit = await click("[aria-controls=listAudit]");
        await press(`Queue to Audit Trail, ${at}`, audit, "#listAudit .ix-row");
      }
    }
  },
  async queue() {
    const total = `${number("queue", 0)} waiting`;
    for (let i = 0; i < runs; i++) {
      probe();
      await selectRow(
        `Open a request, ${total}`,
        '#listQueue .ix-row.pend[aria-current="false"]',
        "#queue .card",
      );
      const audit = await click("[aria-controls=listAudit]");
      await press(`Queue to Audit Trail, ${total}`, audit, "#listAudit");
      const queue = await click("[aria-controls=listQueue]");
      await press(`Audit Trail to Queue, ${total}`, queue, "#listQueue");
    }
  },
  // Nobody touches the window: what its own refresh costs over 10 s.
  async rest() {
    if (params.has("open")) (await click(".ix-row"))();
    await sleep(1000);
    const calls: Record<string, number> = {};
    const busy: number[] = [];
    let began = 0;
    intercept(async ({ action }, next) => {
      calls[action] = (calls[action] ?? 0) + 1;
      if (action === "accesses") began = performance.now();
      const answer = await next();
      // After the handlers that repaint, in the same turn.
      if (action === "history")
        setTimeout(() => {
          void document.body.offsetHeight;
          busy.push(performance.now() - began);
        });
      return answer;
    });
    let mutations = 0;
    const observer = new MutationObserver((list) => {
      mutations += list.length;
    });
    const all = { subtree: true, childList: true, attributes: true, characterData: true };
    observer.observe(document.body, all);
    await sleep(10_000);
    observer.disconnect();
    const running = document
      .getAnimations()
      .filter((a) => a.playState === "running")
      .map((a) => (a as CSSAnimation).animationName);
    Object.assign(extra, { calls, busy, mutations, running });
  },
};

async function run(suite: string) {
  // From here the page fetches, reads and runs the window, as the app does at launch.
  const start = performance.now();
  await import("../preview/main");
  extra.scripts = performance.now() - start;
  const rows = number("rows", 0);
  if (rows) {
    // A wide result up to the host's own cap, instead of the fixtures' few rows.
    const columns = Array.from({ length: 12 }, (_, c) => c + 1);
    const data = {
      fields: columns.map((c) => ({ name: `column_${c}`, typeOid: 25 })),
      rows: Array.from({ length: rows }, (_, r) => columns.map((c) => `value ${r + 1}.${c}`)),
      truncated: false,
      rowCount: rows,
    };
    intercept(async ({ action }, next) => (action === "rows" ? data : next()));
  }
  const daily = number("daily", 0);
  if (daily) {
    // The fixtures spread old decisions thinly: put `daily` of them on each day.
    const order = new Map<string, number>();
    intercept(async ({ action }, next) => {
      const answer = await next();
      if (action === "history")
        for (const entry of (answer as { page: { id: string; decidedAt: number }[] }).page) {
          if (!order.has(entry.id)) order.set(entry.id, order.size);
          entry.decidedAt = Date.now() - (order.get(entry.id)! * 86_400_000) / daily;
        }
      return answer;
    });
  }
  await find("main > .gk, main > .sheet-host");
  if (suite !== "start") await sleep(1200);
  await suites[suite]();
  if (typeof extra.visible === "number") extra.visible -= start;
  probe();
}

let running: Promise<unknown> | undefined;
declare global {
  interface Window {
    capture: { show(steps: string[]): Promise<void>; check: typeof check };
  }
}
// The drawing tool waits 30 s for each of these two answers and writes the second to a file.
window.capture = {
  async show([suite]) {
    running = run(suite).catch((error) => {
      extra.error = String(error);
    });
    await Promise.race([running, sleep(27_000)]);
  },
  check: (async () => {
    await running;
    return { ...extra, probes, results };
  }) as unknown as typeof check,
};
