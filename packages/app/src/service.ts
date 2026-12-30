import { escapeName } from "../../ui/src/html";
import { alertTriangleIcon, checkIcon, shieldCheckIcon } from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { addBack, type Back, failure, heading, refreshIcon, spinner } from "./appearance";
import { tabs } from "./models";
import { setFirstTab } from "./navigation";
import { confirmChange, type Message, runningHeading } from "./profile";
import { tray } from "./queue";
import { delay, follow } from "./readiness";
import type { Tag } from "./tags";
import { usageCard, usageSettings } from "./usage";

type Service = {
  state: "running" | "stopped" | "busy" | "permission" | "login" | "unavailable";
  downloading?: boolean;
  usage?: boolean;
  sound?: { enabled: boolean; blocked: boolean };
  askFirst?: boolean;
  lastConnection?: string | null;
  tabOrder?: string[];
};
export const canManageAgents = (state: Service["state"]) =>
  state === "running" || state === "permission" || state === "login";
export type Running = { running: string; tag?: Tag | null; readOnly?: boolean };
// A running read holds both a service restart and an update.
export const waitForQuery = (
  { running: name, tag, readOnly }: Running,
  ask: (
    heading: Message,
    body: string,
    action: string,
    cancel: string,
  ) => Promise<boolean> = confirmChange,
) =>
  ask(
    runningHeading(name, tag, readOnly),
    "Wait for it to finish before restarting Gatekeeper.",
    "OK",
    "",
  );
export const serviceStatus = () =>
  window.__TAURI__.core.invoke("shell", { action: "service" }) as Promise<Service>;

export function serviceSheet(
  state: Service["state"],
  version: string,
  failed = false,
  downloading = false,
  {
    usage = false,
    sound = { enabled: true, blocked: false },
    askFirst = false,
  }: Pick<Service, "usage" | "sound" | "askFirst"> = {},
  errors: { statistics?: boolean; alertSound?: boolean; firstTab?: boolean } = {},
) {
  const permission = state === "permission";
  const active = canManageAgents(state);
  const blocked = state === "busy" || state === "unavailable";
  const status = permission
    ? "Needs approval"
    : blocked
      ? "Unavailable"
      : active
        ? "Running"
        : "Stopped";
  const warning = permission
    ? "Allow Gatekeeper to run in the background in System Settings."
    : state === "busy"
      ? "The queue is busy."
      : "";
  return `<section class="sheet flow servicebox" aria-labelledby="heading" data-state="${state}">${heading("Settings")}
  <div class="flowbody">${tabs("service", active, downloading)}
  <div class="bunch"><div class="lined">${shieldCheckIcon}<div><b>Gatekeeper service</b><small>${state === "running" ? `<span class="good">${checkIcon}${status}</span>` : `<span class="risk">${status}</span>`}</small></div>
  <button type="button" class="plain control">${state === "running" ? refreshIcon : ""}${permission ? "Open System Settings" : blocked || state === "login" ? "Try again" : "Restart"}</button>${permission ? "" : `<button type="button" class="plain danger" ${state === "stopped" && !failed ? "disabled" : ""}>Disable</button>`}</div>
  </div>
  ${warning || failed ? `<div class="warning${failed ? " failure" : ""}" role="alert">${alertTriangleIcon}<span>${failed ? "Changes couldn’t be saved. Try again." : warning}</span></div>` : ""}
  <section class="bunch alerts" aria-labelledby="tab-label sound-title">
    <div class="lined first-tab">${tray}<div><b id="tab-label">First tab</b><small id="tab-summary">Gatekeeper opens on this tab.</small>${errors.firstTab ? failure.replace(" hidden", "") : ""}</div>
      <select class="set-select" data-setting="firstTab" aria-labelledby="tab-label" aria-describedby="tab-summary"><option>Queue</option><option${askFirst ? " selected" : ""}>Ask</option></select>
    </div>
    <div class="lined"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 0 1 12 0c0 4 1 5 2 7a1 1 0 0 1-1 1.5H5A1 1 0 0 1 4 16c1-2 2-3 2-7ZM10 21a4 4 0 0 0 4 0"/></svg>
      <div><b id="sound-title">Alert sound</b>
        ${
          sound.blocked
            ? `<div class="warning" role="alert" tabindex="0" aria-labelledby="sound-title" aria-describedby="sound-summary">${alertTriangleIcon}<span id="sound-summary">Allow notifications and sounds for Gatekeeper in System Settings > Notifications.</span></div>`
            : '<small id="sound-summary">Play a sound for approval requests and reminders.</small>'
        }
        ${errors.alertSound ? failure.replace(" hidden", "") : ""}</div>
      ${switchInput("alertSound", "Alert sound", sound.enabled && !sound.blocked, { disabled: sound.blocked, describedBy: "sound-summary" })}
    </div>
  </section>
  ${usageCard(usage, !!errors.statistics)}
  <p class="app-version">Version ${escapeName(version)}</p></div>
</section>`;
}

export function service(
  main: HTMLElement,
  version: string,
  agents: () => void,
  close: () => void,
  models: () => void,
  permissions: () => void,
  restart = false,
  returnTo?: Back,
) {
  let last = "",
    live = true,
    busy = false,
    failed = false,
    reading = false;
  const errors: Record<string, boolean> = {};
  const find = (selector: string) => main.querySelector<HTMLButtonElement>(selector)!;
  function exit(callback: () => void) {
    if (busy) return;
    live = false;
    stop();
    callback();
  }
  async function act(operation: "disable" | "permission" | "restart" | "retry") {
    if (busy) return;
    busy = true;
    const sheet = find(".servicebox");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const status = document.createElement("span");
    try {
      if (
        operation === "disable"
          ? !(await confirmChange(
              "Disable the service?",
              "Agents won’t be able to send requests to this app. The service won’t start at login.",
              "Disable",
            ))
          : operation === "restart" &&
            !(await confirmChange(
              "Restart the service?",
              "Agent sessions will end. Pending requests will be declined.",
              "Restart",
            ))
      )
        return;
      sheet.inert = true;
      if (operation !== "permission") {
        // A modal makes everything outside it inert. Keep the announcement inside.
        status.className = "sr-only";
        status.setAttribute("role", "status");
        sheet.after(status);
        timer = setTimeout(() => {
          const label = { restart: "Restarting…", disable: "Disabling…", retry: "Trying again…" }[
            operation
          ];
          find(".servicebox .lined small").insertAdjacentHTML(
            "beforeend",
            `<span class="working">${spinner}${label}</span>`,
          );
          status.textContent = label;
        }, delay);
      }
      const reply = (await window.__TAURI__.core
        .invoke("shell", {
          action: "serviceAction",
          operation,
        })
        .finally(() => {
          clearTimeout(timer);
          status.remove();
          main.querySelector(".servicebox .working")?.remove();
        })) as Service | Running;
      failed = false;
      if ("running" in reply) await waitForQuery(reply);
    } catch {
      failed = true;
    } finally {
      sheet.inert = false;
      busy = false;
      void refresh(true);
    }
  }
  async function change(toggle: HTMLInputElement | HTMLSelectElement, save: Promise<unknown>) {
    busy = true;
    const key = toggle.dataset.setting!;
    const switches = main.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      ".switch:enabled, .set-select",
    );
    for (const control of switches) control.disabled = true;
    try {
      await save;
      errors[key] = false;
    } catch {
      errors[key] = true;
    } finally {
      for (const control of switches) control.disabled = false;
      toggle.focus();
      busy = false;
      if (reading) last = "";
      void refresh(false, toggle);
    }
  }
  async function refresh(focus = false, changed?: HTMLInputElement | HTMLSelectElement) {
    if (!live || busy || reading) return;
    reading = true;
    try {
      const status = await serviceStatus().catch((): Service => ({ state: "unavailable" }));
      if (!live || busy) return;
      const { state, downloading } = status;
      const html = serviceSheet(state, version, failed, downloading, status, errors);
      if (html === last && !focus && !changed) return;
      // Preserve the live switch through a fast save, but repaint on a rollback
      // or any other change, including a new or cleared warning.
      if (changed instanceof HTMLInputElement && !errors[changed.dataset.setting!]) {
        const sound = changed.dataset.setting === "alertSound";
        const enabled = sound ? status.sound?.enabled : status.usage;
        const previous = sound
          ? { ...status, sound: { enabled: !enabled, blocked: !!status.sound?.blocked } }
          : { ...status, usage: !enabled };
        if (
          changed.checked === enabled &&
          last === serviceSheet(state, version, failed, downloading, previous, errors)
        ) {
          last = html;
          return;
        }
      }
      const index = Array.from(main.querySelectorAll("button")).indexOf(
        document.activeElement as HTMLButtonElement,
      );
      last = html;
      const switchFocused = (document.activeElement as HTMLElement | null)?.dataset.setting;
      main.innerHTML = html;
      if (returnTo) addBack(main, { label: returnTo.label, go: () => exit(returnTo.go) });
      usageSettings(main, change);
      const sound = main.querySelector<HTMLInputElement>(".alerts .switch")!;
      sound.onchange = () =>
        change(
          sound,
          window.__TAURI__.core.invoke("shell", {
            action: "setAlertSound",
            enabled: sound.checked,
          }),
        );
      const first = main.querySelector<HTMLSelectElement>(".first-tab select")!;
      first.onchange = () => {
        const ask = first.value === "Ask";
        void change(
          first,
          window.__TAURI__.core
            .invoke("shell", { action: "setFirstTab", ask })
            .then(() => setFirstTab(ask)),
        );
      };
      find(".close").onclick = () => exit(close);
      find(".agents").onclick = () => exit(agents);
      find(".models").onclick = () => exit(models);
      find(".permissions").onclick = () => exit(permissions);
      find(".control").onclick = () =>
        act(state === "permission" ? "permission" : state === "running" ? "restart" : "retry");
      if (find(".danger")) find(".danger").onclick = () => act("disable");
      (focus
        ? find(".control")
        : switchFocused
          ? find(`[data-setting="${switchFocused}"]`)
          : main.querySelectorAll("button")[index]
      )?.focus();
      if (restart && canManageAgents(state)) void act("restart");
      restart = false;
    } finally {
      reading = false;
    }
  }
  const stop = follow(() => void refresh());
  void refresh(true);
}
