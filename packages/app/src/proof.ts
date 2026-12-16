import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import {
  botIcon,
  checkIcon,
  dbCylinderIcon,
  pencilIcon,
  terminalIcon,
} from "../../plugin/src/icons";
import { mountResultGrid } from "../../plugin/src/render/grid";
import { connTag, stepsHtml } from "../../plugin/src/render/inbox";
import { capResult } from "../../plugin/src/result";
import { loadPgParser, readPg } from "../../plugin/src/sql/pg/parse";
import { wasmBytes } from "../../plugin/src/sql/pg/wasm";

function sampleConnection() {
  document.querySelector(".add")!.insertAdjacentHTML(
    "beforebegin",
    `<div class="selected">
      <button class="plain" type="button" disabled aria-label="Edit connection">${pencilIcon}</button>
      <b>Billing</b><div>Read-only</div>
    </div>`,
  );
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
  if (innerHeight !== 760 || ![440, 1000].includes(innerWidth)) throw Error("geometry");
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
    await invoke("shell", { action });
  }
  await snapshot("capture02");
  document.querySelector<HTMLButtonElement>(".sheet .plain")!.click();
  if (
    !document.querySelector("#queue") ||
    document.querySelector(".agent-link, .selected") ||
    document.activeElement !== document.querySelector(".add button")
  )
    throw Error("empty installation");
  await snapshot("captureEmpty");
  document.querySelector<HTMLButtonElement>(".add button")!.click();
  if (
    !document.querySelector(".sheet .btn:disabled") ||
    document.activeElement !== document.querySelector(".sheet .plain")
  )
    throw Error("reopen");
  document.querySelector<HTMLButtonElement>(".sheet .plain")!.click();
  document.querySelector<HTMLButtonElement>(".add button")!.blur();
  sampleConnection();
  await snapshot("capture41");
}
