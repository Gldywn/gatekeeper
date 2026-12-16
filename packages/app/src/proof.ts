import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import { botIcon, checkIcon, dbCylinderIcon, terminalIcon } from "../../plugin/src/icons";
import { mountResultGrid } from "../../plugin/src/render/grid";
import { connTag, stepsHtml } from "../../plugin/src/render/inbox";
import { capResult } from "../../plugin/src/result";
import { loadPgParser, readPg } from "../../plugin/src/sql/pg/parse";
import { wasmBytes } from "../../plugin/src/sql/pg/wasm";
import { cells } from "./rail";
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

function sampleConnection() {
  document.querySelector(".bar-right")!.insertAdjacentHTML(
    "beforebegin",
    `<span class="conn-chip">
      <span class="chip-db">${dbCylinderIcon}</span><span class="chip-name">Billing</span>
      <span class="chip-path">ledger</span></span>
      <span class="agent-link" data-state="connected"><span class="ag-ico">${botIcon}</span></span>`,
  );
  const help = stepsHtml(
    "Nothing to review yet",
    [
      [
        botIcon,
        "An agent proposes SQL",
        "through the Gatekeeper MCP server it is configured with.",
      ],
      [checkIcon, "You review it here", "then approve it, ask for changes, or decline it."],
      [
        terminalIcon,
        "It runs once approved",
        `on ${connTag("Billing")} and the result goes back to the agent.`,
      ],
    ],
    '<span class="em-agents"><span class="em-dot"></span>No agent connected</span>',
  );
  document
    .querySelector(".inbox-panes")!
    .insertAdjacentHTML(
      "beforeend",
      `<section class="pane pane-detail"><div class="pane-body"><div class="pane-empty-host">${help}</div></div></section>`,
    );
}

export async function prove() {
  const { invoke } = window.__TAURI__.core;
  if ((innerHeight > 760 && innerHeight !== 800) || innerWidth < 440 || innerWidth > 1200)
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
    if (action === "capture41") await check(76);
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
    !document.querySelector(".sheet .btn:disabled") ||
    document.activeElement !== document.querySelector(".sheet .plain")
  )
    throw Error("reopen");
  document.querySelector<HTMLButtonElement>(".sheet .plain")!.click();
  const add = document.querySelector<HTMLButtonElement>(".add button")!;
  const rail = document.querySelector("aside")!;
  const list = rail.querySelector(".cells")!;
  const panel = document.querySelector<HTMLElement>(".gk")!;
  async function check(width: number) {
    const rect = panel.getBoundingClientRect();
    if (rect.left !== 76 || rect.width !== innerWidth - 76) return fail("panel moved");
    if (rail.offsetWidth === width) return;
    if (!document.hasFocus()) return fail("inactive window");
    if (width === 76 && rail.matches(":hover")) return fail("pointer over rail");
    return fail(width === 76 ? "collapse" : "expand");
  }
  add.blur();
  list.innerHTML = cells([
    { name: "Billing", selected: true, connected: true, pending: 1 },
    { name: "Warehouse", connected: true, pending: 2 },
    { name: "Sandbox", connected: true, pending: 1, write: true, auto: true },
    { name: "Local" },
  ]);
  await revealTogether(panel, async () => {
    if (innerWidth === 1200 && innerHeight === 800) await captureLoader(panel);
    return sampleConnection;
  });
  await snapshot("captureRail");
  await check(76);
  const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 0.19;
  if (Number.parseFloat(getComputedStyle(rail).transitionDuration) !== duration)
    return fail("timing");
  add.focus();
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
  list.innerHTML = cells([{ name: "Billing", selected: true }]);
  await snapshot("capture41");
}
