import { showSheet } from "./sheet";
import "./usage.css";
import {
  chevronRight,
  externalLinkIcon,
  helpCircleIcon,
  shieldCheckIcon,
  xIcon,
} from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { failure, relief } from "./appearance";
import emblem from "./assets/usage.svg?raw";

const link = `<button type="button" class="more-data" aria-haspopup="dialog">What we send${chevronRight}</button>`;
const title = "Usage statistics";
const events = [
  [
    "day",
    "App activity",
    "Each day of use",
    "How many requests you received and how long you’ve used the app. Both are reported as ranges.",
    "M4 20h16M6 15V9m6 6V3m6 12v-5",
  ],
  [
    "review",
    "Review decisions",
    "Days with requests",
    "How often requests were approved automatically or declined. We send broad ranges, never individual decisions.",
    "M20 11v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10M9 10l3 3 9-9",
  ],
  [
    "setup_step",
    "Setup progress",
    "Once per step",
    "Whether you added a connection, connected an agent, received your first request or made your first decision.",
    "M5 5h11a3.5 3.5 0 1 1 0 7H8a3.5 3.5 0 1 0 0 7h11M16 16l3 3-3 3M5 3a2 2 0 1 0 0 4 2 2 0 1 0 0-4",
  ],
  [
    "agent",
    "Agents connected",
    "Once per client type",
    "The type of agent you connected. We never send session details.",
    "M5 8h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Zm7 0V4H8M1 14h2m18 0h2M9 13v2m6-2v2",
  ],
  [
    "model",
    "Decision model",
    "Monthly",
    "Which decision model you chose, if any, and whether Auto mode is on.",
    "M12 2 21 7 21 17 12 22 3 17 3 7ZM3 7 12 12 21 7M12 12V22M7.5 4.5 16.5 9.5",
  ],
  [
    "platform",
    "Software versions",
    "Monthly",
    "The first two numbers of the app version and the major version of macOS.",
    "M4 4h16a1 1 0 0 1 1 1v12H3V5a1 1 0 0 1 1-1ZM2 20h20",
  ],
  [
    "failure",
    "Failures",
    "At most once per step per day",
    "Which step failed, such as a connection test or an update. We never send error messages or codes.",
    "M12 8v5m0 4v.1M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z",
  ],
];
function record([key, title, frequency, note, icon]: string[]) {
  return `<div class="signal-line">
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icon}"/></svg>
    <div><b id="${key}-title">${title}</b><button type="button" class="explain" data-event="${key}" aria-labelledby="${key}-title" aria-describedby="${key}-tip">${helpCircleIcon}</button></div>
    <span>${frequency}</span><div role="tooltip" id="${key}-tip" hidden>${note}</div>
  </div>`;
}

function hints(root: HTMLDialogElement) {
  let active: HTMLButtonElement | undefined;
  function hide() {
    if (!active) return;
    active.closest(".signal-line")!.querySelector<HTMLElement>("[role=tooltip]")!.hidden = true;
    active.removeAttribute("data-shown");
    active = undefined;
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>(".explain")) {
    const row = button.closest<HTMLElement>(".signal-line")!;
    const tip = row.querySelector<HTMLElement>("[role=tooltip]")!;
    function show() {
      hide();
      active = button;
      button.dataset.shown = "";
      tip.hidden = false;
      const box = row.getBoundingClientRect();
      const pin = button.getBoundingClientRect().left + button.offsetWidth / 2 - box.left;
      const offset = Math.min(
        Math.max(8, pin - tip.offsetWidth / 2),
        box.width - tip.offsetWidth - 8,
      );
      tip.style.left = `${offset}px`;
      tip.style.setProperty("--point", `${pin - offset}px`);
      const heading = row.parentElement!.previousElementSibling!;
      tip.classList.toggle(
        "below",
        box.top - heading.getBoundingClientRect().bottom < tip.offsetHeight + 12,
      );
    }
    button.onpointerenter = button.onfocus = button.onclick = show;
    button.onpointerleave = () => {
      if (document.activeElement !== button && active === button) hide();
    };
    button.onblur = () => {
      if (active === button) hide();
    };
  }
  root.onkeydown = (e) => {
    if (e.key === "Escape" && active) {
      e.stopPropagation();
      e.preventDefault();
      hide();
    }
  };
}

function details() {
  const view = document.createElement("dialog");
  const local = document.body.hasAttribute("data-local-build");
  view.className = "sheet flow usage-detail";
  view.setAttribute("aria-labelledby", "usageTitle");
  view.innerHTML = `<div class="panel-head">${relief}<span class="crest">${emblem}</span><span class="panel-title" id="usageTitle">What we send</span><button class="plain close" aria-label="Close">${xIcon}</button></div>
    <div class="flowbody">
      <section class="service-note">
        ${
          local
            ? "<p>This local build sends no usage data. Your choice applies to published versions.</p>"
            : `<p>Gatekeeper sends its version once per day of use. It marks new installs and the first use each month.</p>
        <i>To turn this off, run <button class="docs">the command${externalLinkIcon}</button> or ask your agent to run it.</i>`
        }
      </section>
      <section><h2>${title}<small>Only if you opt in</small></h2><div class="signals">${events.map(record).join("")}</div></section>
      <p class="never">${shieldCheckIcon}We never send user IDs, device IDs or anything about your databases.</p>
    </div>`;
  document.body.append(view);
  hints(view);
  const docs = view.querySelector<HTMLButtonElement>(".docs");
  if (docs) docs.onclick = () => window.__TAURI__.core.invoke("shell", { action: "usageCommand" });
  view.querySelector<HTMLButtonElement>(".close")!.onclick = () => view.close();
  view.onclose = () => view.remove();
  showSheet(view);
}

export function usageCard(enabled: boolean, failed: boolean) {
  return `<section class="bunch usage" aria-labelledby="usage-title">
      <div class="lined"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"><path d="${events[0][4]}"/></svg>
        <div><div class="usage-label"><b id="usage-title">${title}</b>${link}</div>
        <small id="usage-summary">Share anonymous app statistics without sending anything about your databases.</small>${failed ? failure.replace(" hidden", "") : ""}</div>
        ${switchInput("statistics", title, enabled, { describedBy: "usage-summary" })}
      </div>
    </section>`;
}

const setUsage = (enabled: boolean) =>
  window.__TAURI__.core.invoke("shell", { action: "setUsage", enabled });

export function usageSettings(
  main: HTMLElement,
  change: (toggle: HTMLInputElement, op: Promise<unknown>) => void,
) {
  const toggle = main.querySelector<HTMLInputElement>(".usage .switch")!;
  toggle.onchange = () => change(toggle, setUsage(toggle.checked));
  main.querySelector<HTMLButtonElement>(".more-data")!.onclick = details;
}

export function invitation(dismiss: () => void) {
  const box = document.createElement("section");
  box.className = "invitation";
  box.setAttribute("aria-labelledby", "question");
  box.innerHTML = `
    <img class="prisms" src="${new URL("./assets/usage.svg", import.meta.url).href}" alt="">
    <h2 id="question">Help improve Gatekeeper?</h2>
    <p class="purpose">Share anonymous statistics on setup, requests, agents, decision models, failures and software versions. They help us decide what to improve first.</p>
    <p class="never">${shieldCheckIcon}Nothing about your databases is sent.</p>
    ${link}
    <div class="choices"><button>Turn off</button><button class="accept">Turn on</button></div>${failure}`;
  box.querySelector<HTMLButtonElement>(".more-data")!.onclick = details;
  const buttons = box.querySelectorAll<HTMLButtonElement>(".choices button");
  for (const button of buttons)
    button.onclick = async () => {
      for (const choice of buttons) choice.disabled = true;
      try {
        await setUsage(button.classList.contains("accept"));
        dismiss();
      } catch {
        for (const choice of buttons) choice.disabled = false;
        box.querySelector<HTMLElement>("[role=alert]")!.hidden = false;
      }
    };
  return box;
}
