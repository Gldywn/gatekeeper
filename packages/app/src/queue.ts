import { escapeName } from "../../plugin/src/html";
import {
  botIcon,
  checkIcon,
  chevronLeft,
  dbCylinderIcon,
  gearIcon,
  harnessIcon,
  historyIcon,
  schemaIcon,
  terminalIcon,
  xIcon,
} from "../../plugin/src/icons";
import { connTag, emptyListHtml, stepsHtml } from "../../plugin/src/render/inbox";
import { versionDockHtml } from "../../plugin/src/render/version";

import { relief } from "./appearance";

export const tray =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 13 6 5H18L21 13V19H3ZM3 13H9L10 15H14L15 13H21"/></svg>';
export function vignette(icon: string) {
  const echoes = [
    [-74, 0],
    [-42, -19],
    [-42, 19],
    [42, -19],
    [42, 19],
    [74, 0],
  ];
  return (
    '<span class="vignette" aria-hidden="true"><svg viewBox="-90 -40 180 80">' +
    echoes
      .map(
        ([x, y]) =>
          '<use href="#cell" x="' +
          x +
          '" y="' +
          y +
          '" color="#c6c6d6" fill-opacity=".034" stroke-opacity=".14" opacity="' +
          (Math.abs(x) > 50 ? 0.35 : 0.85) +
          '"/>',
      )
      .join("") +
    '<use href="#cell" transform="scale(1.75)" color="#ffca70" fill-opacity=".1" stroke-opacity=".48"/></svg>' +
    icon +
    "</span>"
  );
}

const starGlyph =
  '<svg class="star" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>';
const feedbackGlyph =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22z"/><path d="M9.5 9h5M9.5 13h3"/></svg>';

export const sidebar = `<aside aria-labelledby="connections"><strong id="connections">Connections</strong>
    <div class="cells"></div>
    <div class="add"><button type="button" class="plain">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg><span>Add connection</span>
    </button></div>
  </aside>`;

function instructions(name: string) {
  const help = stepsHtml("Nothing to review yet", [
    [botIcon, "An agent proposes SQL", "through the Gatekeeper MCP server it is configured with."],
    [checkIcon, "You review it here", "then approve it, ask for changes, or decline it."],
    [
      terminalIcon,
      "It runs once approved",
      `on ${connTag(name)} and the result goes back to the agent.`,
    ],
  ]);
  return `<section class="pane pane-detail" aria-label="Selected"><div class="pane-body" id="detailBody">
    <button class="detail-close pane-close" type="button" aria-label="Close details" title="Close details" hidden>${xIcon}</button>
    <button class="pane-back" type="button">${chevronLeft}Back to the list</button>
    <div class="pane-empty-host">${help}</div><div class="queue" id="queue"></div><div class="detail-host" id="detail" hidden></div></div></section>`;
}

export function queue(version: string, profile?: { name: string; database: string }) {
  const chip = versionDockHtml({ kind: "ok", version });
  const marks = ["claude", "codex", "opencode"]
    .map((client) => `<span class="ae-tile">${harnessIcon(client)}</span>`)
    .join("");
  return `
    <div class="app-top">
      <div class="bar"><span class="hive-wrap" aria-hidden="true">${relief}</span>
        ${profile ? `<span class="conn-chip"><span class="chip-db">${dbCylinderIcon}</span><span class="chip-name">${escapeName(profile.name)}</span><span class="chip-path">${escapeName(profile.database)}</span></span>` : ""}
        <span class="bar-right">
          <span class="sa-hint-wrap"><button type="button" class="sa-hint" aria-label="Schema access" ${profile ? "" : "disabled"}>${schemaIcon}<span class="sa-dot"></span><span class="sa-check">${checkIcon}</span></button></span>
          <span class="dsep"></span>
          <button type="button" class="gear" aria-label="Settings" ${profile ? "" : "disabled"}>${gearIcon}</button>
        </span>
      </div>
      <section class="agents-strip"><span class="strip-label">Agents</span><div class="agents-empty"><span class="ae-marks" aria-hidden="true">${marks}</span><span class="ae-title">No agent connected</span></div></section>
    </div>
    <div class="inbox" id="inbox" data-show="list"><div class="inbox-panes">
      <section class="pane pane-list">
        <div class="pane-head"><div class="pane-tabs" role="tablist">
          <button type="button" class="pane-tab" role="tab" aria-selected="true" aria-controls="listQueue">${tray}Queue<span class="n" id="queueCount"></span></button>
          <button type="button" class="pane-tab" role="tab" aria-selected="false" aria-controls="listAudit" tabindex="-1" ${profile ? "" : "disabled"}>${historyIcon}Audit Trail</button>
        </div></div>
        <div class="pane-body" id="listQueue" role="tabpanel" tabindex="-1">${emptyListHtml("queue", "", vignette)}</div>
        <div class="pane-body" id="listAudit" role="tabpanel" tabindex="-1" hidden></div>
      </section>
      ${profile ? instructions(profile.name) : ""}
    </div></div>
    <footer class="status-bar">
      <span class="ver-dock ${chip.cls}">${chip.html}</span>
      <div class="cta-cluster">
        <button type="button" class="cta-fab star twinkle" disabled aria-label="Star Gatekeeper on GitHub">${starGlyph}</button>
        <button type="button" class="cta-fab fb" disabled aria-label="Request a feature">${feedbackGlyph}</button>
      </div>
    </footer>`;
}
