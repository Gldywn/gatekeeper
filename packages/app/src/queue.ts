import {
  agentBadge,
  arrowUpCircleIcon,
  botIcon,
  checkIcon,
  chevronLeft,
  downloadIcon,
  harnessIcon,
  historyIcon,
  messageIcon,
  slidersIcon,
  terminalIcon,
  xIcon,
} from "../../ui/src/icons";
import { autoIcon } from "../../ui/src/render/auto";
import { mention } from "../../ui/src/render/connection";
import { emptyListHtml, stepsHtml } from "../../ui/src/render/inbox";
import { relief, updateAvailable } from "./appearance";
import { helpAuto } from "./modes";
import { identity } from "./rail";

/** The agents of Ask by their harness, in the order of the menu. */
export const askAgents: Record<string, string> = { "codex-cli": "Codex", claude: "Claude" };
export const askMark = (agent: string) => agentBadge(agent, askAgents[agent], true);
export const sharingLabel = (shared: boolean, agent: string) =>
  `${shared ? "Shared" : "Not shared"} with ${askAgents[agent]} ${askMark(agent)}`;
export const sharing = (shared: boolean, agent: string) =>
  `<span class="sharing" tabindex="-1">${sharingLabel(shared, agent)}</span>`;

export const tray =
  '<svg viewBox="0 0.9 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 13 6 5H18L21 13V19H3ZM3 13H9L10 15H14L15 13H21"/></svg>';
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

export function reviewSteps(profile: { name: string }) {
  return stepsHtml("Nothing to review yet", [
    [botIcon, "An agent proposes SQL", "through the Gatekeeper MCP server it is configured with."],
    [checkIcon, "You review it here", "then approve it, ask for changes, or decline it."],
    [
      terminalIcon,
      "It runs once approved",
      `on${mention(profile, " ")}and the result goes back to the agent.`,
    ],
  ]);
}

function instructions(profile: { name: string }) {
  return `<section class="pane pane-detail" aria-label="Selected"><div class="pane-body" id="detailBody">
    <button class="detail-close pane-close" type="button" aria-label="Close details" title="Close details" hidden>${xIcon}</button>
    <button class="pane-back" type="button">${chevronLeft}Back to the list</button>
    <div class="pane-empty-host">${reviewSteps(profile)}</div><div class="queue" id="queue"></div><div class="detail-host" id="detail" hidden></div></div></section>`;
}

export function queue(profile?: { name: string; database: string }) {
  const marks = ["claude-code", "codex", "opencode"]
    .map((client) => `<span class="ae-tile">${harnessIcon(client)}</span>`)
    .join("");
  return `
    <div class="app-top">
      <div class="bar"><span class="hive-wrap" aria-hidden="true">${relief}</span>
        ${profile ? `<span class="conn-chip"><button type="button" class="inspect" aria-expanded="false">${identity(profile)}<svg class="disclosure" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2.5 4.5 3.5 3.4 3.5-3.4"/></svg></button></span><div class="quick"></div><div class="auto-tools"><label class="auto-name" for="instant">Auto mode</label>${helpAuto}<button id="instant" class="auto-action rocker" role="switch" aria-label="Auto mode" aria-checked="false" disabled><span class="auto-value">Off</span><span class="slider"><span class="spark">${autoIcon}</span></span></button></div>` : ""}
        <span class="bar-right">
          <button type="button" class="gear" aria-label="Connection settings" title="Connection settings" ${profile ? "" : "disabled"}>${slidersIcon}</button>
        </span>
      </div>
      <section class="agents-strip"><span class="strip-label">Agents</span><div class="agents-empty"><span class="ae-marks" aria-hidden="true">${marks}</span><span class="ae-title">No agent connected</span></div></section>
    </div>
    <div class="inbox" id="inbox" data-show="list"><div class="inbox-panes">
      <section class="pane pane-list">
        <div class="pane-head"><div class="pane-tabs" role="tablist">
          <button type="button" class="pane-tab" role="tab" aria-selected="true" aria-controls="listQueue">${tray}Queue<span class="n" id="queueCount"></span></button>
          <button type="button" class="pane-tab" role="tab" aria-selected="false" aria-controls="listAsk" tabindex="-1" ${profile ? "" : "disabled"}>${messageIcon}Ask</button>
          <button type="button" class="pane-tab" role="tab" aria-selected="false" aria-controls="listAudit" tabindex="-1" ${profile ? "" : "disabled"}>${historyIcon}Audit Trail</button>
        </div><button type="button" class="detail-close" data-export-open aria-haspopup="dialog" aria-label="Export the Audit Trail" title="Export the Audit Trail" hidden>${downloadIcon}</button></div>
        <div class="pane-body" id="listQueue" role="tabpanel" tabindex="-1">${emptyListHtml("queue", vignette)}</div>
        <div class="pane-body" id="listAsk" role="tabpanel" tabindex="-1" hidden></div>
        <div class="pane-body" id="listAudit" role="tabpanel" tabindex="-1" hidden></div>
      </section>
      ${profile ? instructions(profile) : ""}
    </div></div>
    <footer class="status-bar">
      <button type="button" class="ver-dock" aria-haspopup="dialog" aria-label="${updateAvailable} Settings" title="${updateAvailable}">${arrowUpCircleIcon}</button>
      <div class="cta-cluster">
        <button type="button" class="cta-fab star twinkle" aria-label="Star Gatekeeper on GitHub">${starGlyph}<span class="cta-lbl">Star on GitHub</span></button>
        <button type="button" class="cta-fab fb" aria-haspopup="dialog" aria-label="Give feedback">${feedbackGlyph}<span class="cta-lbl">Give feedback</span><strong hidden></strong></button>
      </div>
    </footer>`;
}
