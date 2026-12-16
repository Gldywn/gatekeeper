import { escapeHtml, escapeName } from "../../plugin/src/html";
import {
  agentBadge,
  botIcon,
  checkIcon,
  copyIcon,
  dbCylinderIcon,
  xCircleIcon,
  xIcon,
} from "../../plugin/src/icons";
import type { Profile } from "./profile";
import { revealTogether } from "./readiness";

export const clients = {
  "codex-cli": "Codex CLI",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
};
export type Client = keyof typeof clients;
type Link = { reference: string; relay: string };

function shell(value: string) {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

const config = "~/.config/opencode/opencode.json";
export function instructions(client: Client, { reference, relay }: Link, name: string) {
  const command = `${shell(relay)} --access ${shell(reference)}`;
  const settings =
    client === "codex-cli"
      ? `codex mcp add gatekeeper -- ${command}`
      : client === "claude-code"
        ? `claude mcp add gatekeeper --scope user -- ${command}`
        : `{ "mcp": { "gatekeeper": {
  "type": "local",
  "command": [${JSON.stringify(relay)}, "--access", ${JSON.stringify(reference)}],
  "enabled": true
} } }`;
  const skill = "npx skills add Gldywn/gatekeeper";
  const test = `Run SELECT 1 through Gatekeeper on ${/^[\p{Letter}\p{Number} _-]+$/u.test(name) ? name : JSON.stringify(name)}.`;
  const instruction =
    client === "opencode"
      ? `Merge this MCP entry into ${config}.`
      : "Run this command to add the MCP server.";
  const prompt = `${instruction}\n${settings}\n\nInstall the gatekeeper skill for ${clients[client]}.\n${skill}\n\n${test}`;
  return [prompt, settings, skill, test];
}

export function heading(name: string, icon = botIcon) {
  return `<div class="panel-head"><span class="panel-head-ico">${icon}</span><span class="panel-title" id="heading">${name}</span><button type="button" class="plain close" aria-label="Close">${xIcon}</button></div>`;
}

export function setup(main: HTMLElement, profile: Profile, close: () => void) {
  function select(client: Client, first = false) {
    void revealTogether(main, async () => {
      const link = (await window.__TAURI__.core.invoke("shell", {
        action: "setup",
        client,
      })) as Link;
      const text = instructions(client, link, profile.name);
      const block = (heading: string, i: number) =>
        `<section class="setup-step"><b>${heading}</b><div class="snippet"><pre>${escapeHtml(text[i])}</pre><button type="button" class="plain copy">${copyIcon}Copy</button></div></section>`;
      const tabs = (Object.keys(clients) as Client[])
        .map(
          (id) =>
            `<button type="button" data-client="${id}" aria-pressed="${client === id}">${agentBadge(id)}${clients[id]}</button>`,
        )
        .join("");
      const html = `<section class="sheet flow setup" aria-labelledby="heading">${heading("Connect an agent")}
        <div class="flowbody">
        <div class="connected">${dbCylinderIcon}<b>${escapeName(profile.name)}</b><code>${escapeName(profile.database)}</code></div>
        <div class="tabs">${tabs}</div>
        <button type="button" class="sa-enable tonal ev-copy copy">${copyIcon}Copy prompt for your agent</button>
        <div class="rule">or set up manually</div>
        ${block(`1. Add the MCP server${client === "opencode" ? ` <code>${config}</code>` : ""}`, 1)}
        ${block("2. Install the gatekeeper skill", 2)}
        ${block("3. Ask your agent", 3)}
        </div></section>`;
      return () => {
        main.innerHTML = html;
        main.querySelector<HTMLButtonElement>(".close")!.onclick = close;
        for (const tab of main.querySelectorAll<HTMLButtonElement>("[data-client]")) {
          tab.onclick = () => {
            if (tab.dataset.client !== client) select(tab.dataset.client as Client);
          };
        }
        main.querySelectorAll<HTMLButtonElement>(".copy").forEach((button, index) => {
          button.onclick = async () => {
            const mark = button.querySelector("svg")!;
            try {
              await navigator.clipboard.writeText(text[index]);
              mark.outerHTML = checkIcon;
            } catch {
              mark.outerHTML = xCircleIcon;
            }
            setTimeout(() => {
              button.querySelector("svg")!.outerHTML = copyIcon;
            }, 1200);
          };
        });
        main.querySelector<HTMLElement>(first ? ".close" : '[aria-pressed="true"]')?.focus();
      };
    });
  }
  select("codex-cli", true);
}
