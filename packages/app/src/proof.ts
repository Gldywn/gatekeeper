import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import { botIcon, checkIcon, dbCylinderIcon, terminalIcon } from "../../plugin/src/icons";
import { mountResultGrid } from "../../plugin/src/render/grid";
import { connTag, stepsHtml } from "../../plugin/src/render/inbox";
import { capResult } from "../../plugin/src/result";
import { loadPgParser, readPg } from "../../plugin/src/sql/pg/parse";
import { wasmBytes } from "../../plugin/src/sql/pg/wasm";
import { cells } from "./rail";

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
  for (const payload of [{}, { action: "version", extra: true }, { action: "unknown" }]) {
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
  async function snapshot(action: string) {
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (action === "captureOpen") check(286);
    if (action === "capture41") check(76);
    await invoke("shell", { action });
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
  const panel = document.querySelector(".gk")!;
  function check(width: number) {
    const rect = panel.getBoundingClientRect();
    if (rail.offsetWidth !== width || rect.left !== 76 || rect.width !== innerWidth - 76)
      throw Error("rail geometry");
  }
  add.blur();
  sampleConnection();
  list.innerHTML = cells([
    { name: "Billing", selected: true, connected: true, pending: 1 },
    { name: "Warehouse", connected: true, pending: 2 },
    { name: "Sandbox", connected: true, pending: 1, write: true, auto: true },
    { name: "Local" },
  ]);
  await snapshot("captureRail");
  check(76);
  const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 0.19;
  if (Number.parseFloat(getComputedStyle(rail).transitionDuration) !== duration)
    throw Error("rail timing");
  add.focus();
  const escaped = new Promise<void>((resolve) => {
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.isTrusted && event.key === "Escape") resolve();
      },
      { once: true },
    );
  });
  await snapshot("captureOpen");
  await escaped;
  const queue = document.querySelector<HTMLElement>("#queue")!;
  if (document.activeElement !== queue || getComputedStyle(queue).outlineStyle !== "none")
    throw Error("rail focus");
  list.innerHTML = cells([{ name: "Billing", selected: true }]);
  await snapshot("capture41");
}
