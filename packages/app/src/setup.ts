import { connectionLabel } from "../../shared/src/connection";
import { escapeHiddenJson } from "../../sql/src/sanitize";
import { agentBadge, botIcon, checkIcon, copyIcon, xCircleIcon } from "../../ui/src/icons";
import type { ConnectionName } from "../../ui/src/types";
import { heading, setupStep } from "./appearance";
import { askRow, askWindow, type Connect, instruction, setupHint, snippet } from "./ask";
import type { Profile } from "./profile";
import { identity } from "./rail";
import { revealTogether } from "./readiness";
import { canManageAgents, serviceStatus } from "./service";
import { allowSetup } from "./update";

export const clients = {
  "codex-cli": "Codex CLI",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  other: "Other",
};
export type Client = keyof typeof clients;
type Link = { reference: string; relay: string };

function shell(value: string) {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

const config = "~/.config/opencode/opencode.json";
export function instructions(client: Client, { reference, relay }: Link, profile: ConnectionName) {
  const name = connectionLabel(profile.name, profile.tag?.name, profile.readOnly ?? false);
  // A name with a hidden character, even one counted as a letter, goes quoted with its escapes.
  const quoted = escapeHiddenJson(JSON.stringify(name));
  const target =
    /^[\p{Letter}\p{Number} _-]+$/u.test(name) && quoted === JSON.stringify(name) ? name : quoted;
  if (client === "other")
    return [
      instruction(
        profile,
        `Add a local stdio MCP server named "gatekeeper" to this client's MCP settings. Use ${JSON.stringify(relay)} as the command and ["--access", ${JSON.stringify(reference)}] as its arguments. Preserve the other entries. Do not print the access reference. If you need a restart, tell me how to reconnect. Then use Gatekeeper to propose SELECT 1 on`,
        target,
        ". Wait for my approval and confirm that it returns 1.",
      ),
    ];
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
  const test = "Run SELECT 1 through Gatekeeper on";
  const intro =
    client === "opencode"
      ? `Merge this MCP entry into ${config}.`
      : "Run this command to add the MCP server.";
  const prompt = `${intro}\n${settings}\n\nInstall the gatekeeper skill for ${clients[client]}.\n${skill}\n\n${test}`;
  return [
    instruction(profile, prompt, target, "."),
    snippet(settings),
    snippet(skill),
    instruction(profile, test, target, "."),
  ];
}

export function setupIntro(client: Client) {
  return client === "other"
    ? "Your agent will add Gatekeeper to your MCP settings and test the connection with SELECT 1."
    : `Your agent will add Gatekeeper to ${clients[client]}, install the gatekeeper skill and test the connection with SELECT 1.`;
}

// The page stays in memory while setup is open, so closing setup returns to it unchanged.
// Without a running service setup cannot load, so the person goes to the service controls.
export const connectAgent =
  (main: HTMLElement, unavailable: (resume: () => void) => void): Connect =>
  async (profile, reopen) => {
    const page = [...main.childNodes];
    const { state } = await serviceStatus().catch(() => ({ state: "unavailable" as const }));
    if (main.firstChild !== page[0]) return;
    const body = main.querySelector(".flowbody");
    const top = body?.scrollTop ?? 0;
    const back = () => {
      main.replaceChildren(...page);
      // A menu command closes setup and then this screen in one go: only a real return reopens.
      queueMicrotask(() => {
        if (!page[0]?.isConnected) return;
        reopen();
        const restored = main.querySelector(".flowbody");
        if (restored) restored.scrollTop = top;
      });
    };
    if (!canManageAgents(state)) return unavailable(back);
    if (!(await setup(main, profile, back, back, "Ask your agent").catch(() => false))) back();
  };

export async function setup(
  main: HTMLElement,
  profile: Profile,
  close: () => void,
  back?: () => void,
  label = "Agents",
  done?: () => void,
) {
  // Before anything changes, so Cancel leaves the previous page as it was.
  if (!(await allowSetup())) return false;
  function select(client: Client, first = false) {
    return revealTogether(main, async () => {
      const link = (await window.__TAURI__.core.invoke("shell", {
        action: "setup",
        client,
      })) as Link;
      const text = instructions(client, link, profile);
      const block = (heading: string, i: number) =>
        `<section class="setup-step"><b>${heading}</b><div class="snippet"><pre>${text[i].html}</pre><button type="button" class="plain copy">${copyIcon}Copy</button></div></section>`;
      const tabs = (Object.keys(clients) as Client[])
        .map(
          (id) =>
            `<button type="button" data-client="${id}" aria-pressed="${client === id}">${id === "other" ? botIcon : agentBadge(id)}${clients[id]}</button>`,
        )
        .join("");
      const html = `<section class="sheet flow setup" aria-labelledby="heading">${heading("Connect an agent", { back: back ? label : undefined })}
        <div class="flowbody">
        <div class="connected">${identity(profile)}</div>
        <div class="tabs">${tabs}</div>
        ${askRow(setupHint)}
        ${
          client === "other"
            ? ""
            : `<div class="rule">or set up manually</div>
        ${block(`1. Add the MCP server${client === "opencode" ? ` <code>${config}</code>` : ""}`, 1)}
        ${block("2. Install the gatekeeper skill", 2)}
        ${block("3. Ask your agent", 3)}`
        }
        </div></section>`;
      return () => {
        main.innerHTML = html;
        if (done) setupStep(main, 3, done);
        main.querySelector<HTMLButtonElement>(".close")!.onclick = close;
        if (back) main.querySelector<HTMLButtonElement>(".back")!.onclick = back;
        for (const tab of main.querySelectorAll<HTMLButtonElement>("[data-client]")) {
          tab.onclick = () => {
            if (tab.dataset.client !== client) void select(tab.dataset.client as Client);
          };
        }
        const ask = main.querySelector<HTMLButtonElement>(".ask-row")!;
        ask.onclick = () =>
          askWindow(ask, { kind: "setup", profile, intro: setupIntro(client), prompt: text[0] });
        main.querySelectorAll<HTMLButtonElement>(".copy").forEach((button, index) => {
          button.onclick = async () => {
            const mark = button.querySelector("svg")!;
            try {
              await navigator.clipboard.writeText(text[index + 1].text);
              mark.outerHTML = checkIcon;
            } catch {
              mark.outerHTML = xCircleIcon;
            }
            setTimeout(() => {
              button.querySelector("svg")!.outerHTML = copyIcon;
            }, 1200);
          };
        });
        main
          .querySelector<HTMLElement>(first && !done ? ".close" : '[aria-pressed="true"]')
          ?.focus();
      };
    });
  }
  return select("codex-cli", true);
}
