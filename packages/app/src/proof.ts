import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import { mountResultGrid } from "../../plugin/src/render/grid";
import { capResult } from "../../plugin/src/result";
import { loadPgParser, readPg } from "../../plugin/src/sql/pg/parse";
import { wasmBytes } from "../../plugin/src/sql/pg/wasm";
import { revealTogether } from "./readiness";

export async function captureLoader(region = document.body) {
  const tick = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  while (!region.querySelector(".loading-cover")) await tick();
  const cover = region.querySelector<HTMLElement>(".loading-cover")!;
  const launch = region === document.body;
  if (!region.inert || cover.textContent?.trim()) throw Error("loader scope");
  if (
    launch
      ? document.querySelector("header, main")
      : document.body.inert || document.querySelector("aside")!.closest("[inert]")
  )
    throw Error("incomplete reveal");
  const bounds = cover.getBoundingClientRect();
  const scale = cover.querySelector("svg")!.getBoundingClientRect().width / 220;
  if (
    bounds.left !== (launch ? 0 : 77) ||
    bounds.top !== (launch ? 0 : 47) ||
    Math.abs(scale - (launch ? 1 : 0.74)) > 0.001
  )
    throw Error("loader geometry");
  const motion = cover.getAnimations({ subtree: true });
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (motion.length !== (reduced ? 0 : 2)) throw Error("loader motion");
  for (const animation of motion) animation.pause();
  for (let frame = 0; frame < (launch && !reduced ? 128 : 1); ++frame) {
    for (const animation of motion) animation.currentTime = launch ? frame * 50 : 1900;
    await tick();
    await tick();
    await window.__TAURI__.core.invoke(
      "shell",
      launch ? { action: "captureLoader", frame } : { action: "captureContext" },
    );
  }
}

export async function prove() {
  const { invoke } = window.__TAURI__.core;
  const wide = innerWidth === 1900 && innerHeight === 960;
  if (
    !wide &&
    ((innerHeight > 760 && innerHeight !== 800) || innerWidth < 440 || innerWidth > 1200)
  )
    throw Error("geometry");
  if (
    document.body.inert ||
    document.querySelector(".loading-cover") ||
    !document.querySelector("header + main .sheet")
  )
    throw Error("launch reveal");
  for (const payload of [
    {},
    { action: "version", extra: true },
    { action: "unknown" },
    { action: "captureLoader", frame: 128 },
    { action: "captureLoader", frame: 0, extra: true },
    { action: "captureContext", extra: true },
    { action: "proofFailed", check: "unknown" },
    { action: "proofFailed", check: "timing", extra: true },
  ]) {
    if (
      await invoke("shell", payload).then(
        () => true,
        () => false,
      )
    )
      throw Error("unexpected IPC");
  }
  const policy = new Promise<string>((resolve) => {
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective.startsWith("script-src")) resolve(event.originalPolicy);
    });
  });
  const denied = document.createElement("script");
  denied.src = "data:text/javascript,";
  document.head.append(denied);
  const csp = await policy;
  if (!csp.includes("'wasm-unsafe-eval'") || /'unsafe-(eval|inline)'/.test(csp)) throw Error("CSP");
  if (!(await loadPgParser(wasmBytes))) throw Error("WASM");
  const parsed = readPg("SELECT 17 AS proof");
  const stmt = parsed && parsed !== "ambiguous" && parsed.tree.stmts?.[0]?.stmt;
  if (!stmt || !("SelectStmt" in stmt)) throw Error("parser");
  const grid = document.createElement("div");
  grid.style.position = "absolute";
  grid.style.visibility = "hidden";
  document.body.append(grid);
  const table = mountResultGrid(grid, capResult([{ proof: "17" }], [{ name: "proof" }]), 180);
  await new Promise<void>((resolve) => table.on("tableBuilt", resolve));
  if (grid.querySelector(".tabulator-cell")?.textContent !== "17") throw Error("grid");
  table.destroy();
  grid.remove();
  async function fail(check: string): Promise<never> {
    await invoke("shell", { action: "proofFailed", check });
    throw Error(check);
  }
  async function snapshot(action: string) {
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (action === "captureOpen") await check(286);
    if (action === "capture41" && document.querySelector("aside")!.offsetWidth !== 76)
      return fail("collapse");
    await invoke("shell", { action }).catch(() => fail("snapshot"));
  }
  await snapshot("capture02");
  document.querySelector<HTMLButtonElement>(".sheet .plain")!.click();
  if (
    !document.querySelector("#queue") ||
    document.querySelector(".agent-link, .cell") ||
    document.activeElement !== document.querySelector(".add button")
  )
    throw Error("empty installation");
  document.querySelector<HTMLButtonElement>(".add button")!.blur();
  await snapshot("captureEmpty");
  document.querySelector<HTMLButtonElement>(".add button")!.click();
  if (
    !document.querySelector(".sheet .btn:enabled") ||
    document.activeElement !== document.querySelector(".sheet .plain")
  )
    throw Error("reopen");
  const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const set = (key: string, value: string) => {
    const input = get<HTMLInputElement>(`[name="${key}"]`);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  async function click(selector: string, ready: string) {
    get(selector).click();
    for (let i = 0; i < 200; ++i) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (document.querySelector(ready) && !document.querySelector("[inert]")) return;
    }
    await fail("snapshot");
  }
  get(".sheet .btn").click();
  await snapshot("capture03");
  const canary = crypto.randomUUID();
  set(
    "url",
    `postgres://analyst:${canary}@db.example.com/ledger?options=${canary}&sslcert=${canary}`,
  );
  await click(".import", ".saved");
  if (document.body.innerHTML.includes(canary)) return fail("snapshot");
  await snapshot("capture36");
  get(".cancel").click();
  get(".add button").click();
  get(".sheet .btn").click();
  set("url", `postgres://analyst:${canary}@db.example.com/ledger`);
  await click(".import", ".saved");
  await snapshot("capture04");
  set("name", "Billing");
  const mode = get<HTMLSelectElement>("select");
  mode.value = "disable";
  mode.dispatchEvent(new Event("input", { bubbles: true }));
  await snapshot("captureTLS");
  mode.value = "verify-full";
  mode.dispatchEvent(new Event("input", { bubbles: true }));
  const ca = get<HTMLInputElement>('[type="file"]');
  const data = new DataTransfer();
  data.items.add(new File([canary], "root.pem"));
  ca.files = data.files;
  ca.dispatchEvent(new Event("change"));
  if (get(".saved") || !get('[name="password"]')) return fail("snapshot");
  set("password", canary);
  for (const [id, role, readOnly] of [
    ["05", true, true],
    ["05a", false, true],
    ["05b", true, false],
    ["05c", false, false],
  ] as const) {
    set("role", role ? "report_reader" : "");
    if (get<HTMLInputElement>(".switch").checked !== readOnly) get(".switch").click();
    await click(".test", ".testresult");
    if (!!get(".testresult dd") !== role) return fail("snapshot");
    await snapshot(`capture${id}`);
  }
  set("name", "Accounts");
  set("role", "report_reader");
  get(".switch").click();
  await click(".btn", ".cell");
  const id = get(".cell").dataset.profile;
  get(".cell .plain").click();
  set("name", "Billing");
  await snapshot("capture32");
  await click(".btn", ".cell");
  if (get(".cell").dataset.profile !== id || get(".chip-name").textContent !== "Billing")
    return fail("snapshot");
  get(".cell .plain").click();
  for (const [selector, screen] of [
    [".forget", "34"],
    [".remove", "35"],
  ]) {
    await click(selector, "dialog");
    await snapshot(`capture${screen}`);
    get("dialog button").click();
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  get(".replace").click();
  await snapshot("capture33");
  set("password", canary.slice(0, 4));
  await click(".btn", "dialog");
  await snapshot("capture39");
  get("dialog button").click();
  await new Promise((resolve) => setTimeout(resolve, 80));
  set("password", canary);
  set("user", "unavailable");
  await click(".test", ".failure");
  await snapshot("capture37");
  get(".cancel").click();
  for (const name of ["Billing EU", "Billing US", "Orders EU", "Orders US"]) {
    get(".add button").click();
    get(".sheet .btn").click();
    set("name", name);
    set("host", "db.example.com");
    set("user", "analyst");
    set("database", "ledger");
    await click(".btn", ".cell");
  }
  const marks = [...document.querySelectorAll(".mark")].map((el) => el.textContent);
  if (marks.join() !== "B,BE,BU,OE,OU") return fail("snapshot");
  await click(".select", ".select[aria-current]");
  if (get(".chip-name").textContent !== "Billing") return fail("snapshot");
  const rail = document.querySelector("aside")!;
  const panel = document.querySelector<HTMLElement>(".gk")!;
  async function check(width: number) {
    const rect = panel.getBoundingClientRect();
    if (rect.left !== 76 || rect.width !== innerWidth - 76) return fail("panel moved");
    if (rail.offsetWidth === width) return;
    if (!document.hasFocus()) return fail("inactive window");
    if (width === 76 && rail.matches(":hover")) return fail("pointer over rail");
    return fail(width === 76 ? "collapse" : "expand");
  }
  await revealTogether(panel, async () => {
    if (innerWidth === 1200 && innerHeight === 800) await captureLoader(panel);
    return () => {};
  });
  await snapshot("captureRail");
  await check(76);
  const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 0.19;
  if (Number.parseFloat(getComputedStyle(rail).transitionDuration) !== duration)
    return fail("timing");
  get(".select").focus();
  const escaped = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), 5000);
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.isTrusted && event.key === "Escape") resolve(true);
      },
      { once: true },
    );
  });
  await snapshot("captureOpen");
  if (!(await escaped)) return fail("escape");
  const queue = document.querySelector<HTMLElement>("#queue")!;
  if (document.activeElement !== queue || getComputedStyle(queue).outlineStyle !== "none")
    return fail("focus");
  await click(".setup-link", ".setup");
  await snapshot("capture07");
  await click('[data-client="claude-code"]', '[data-client="claude-code"][aria-pressed="true"]');
  await snapshot("capture50");
  await click('[data-client="opencode"]', '[data-client="opencode"][aria-pressed="true"]');
  await snapshot("capture51");
  await click(".close", "#queue");
  const sample = async (sample: string) => {
    await invoke("shell", { action: "captureSample", sample });
    await new Promise((resolve) => setTimeout(resolve, 2000));
  };
  await sample("codex-cli");
  await snapshot("capture12");
  get(".add button").click();
  get(".sheet .btn").click();
  set("name", "Warehouse");
  set("host", "reports.example.com");
  set("user", "offline");
  set("database", "sales");
  await click(".btn", ".cell");
  await sample("warehouse");
  await snapshot("capture38");
  await sample("claude-code");
  await sample("opencode");
  await click(".setup-link", "[data-agent]");
  await snapshot("capture43");
  await click('[data-agent="0"]', ".access");
  if (document.querySelectorAll(".grantrow").length !== 2) return fail("snapshot");
  await snapshot("capture15");
  await click(".done", "[data-agent]");
  if (document.activeElement !== get('[data-agent="0"]')) return fail("focus");
  await click('[data-agent="0"]', ".access");
  await sample("close");
  await snapshot("capture16");
  await click("[data-withdraw]", "dialog");
  await snapshot("capture17");
  await click("dialog .danger", ".grantrow:only-of-type, .access:not(:has([data-withdraw='1']))");
  await snapshot("capture18");
  await click(".revoke", "dialog");
  await snapshot("capture19");
  await click("dialog .danger", ".roster");
  await click(".close", "#queue");
  await snapshot("capture41");
}
