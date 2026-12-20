import { escapeName } from "../../ui/src/html";
import { alertTriangleIcon, checkIcon, shieldCheckIcon } from "../../ui/src/icons";
import { mention } from "../../ui/src/render/connection";
import { type Color, heading, refreshIcon } from "./appearance";
import { tabs } from "./models";
import { confirmChange, type Message } from "./profile";
import { usageCard, usageSettings } from "./usage";

type Service = {
  state: "running" | "stopped" | "busy" | "permission" | "login" | "unavailable";
  downloading?: boolean;
  usage?: boolean;
};
export const canManageAgents = (state: Service["state"]) =>
  state === "running" || state === "permission" || state === "login";
export type Running = { running: string; color?: Color };
// A running read holds both a service restart and an update.
export const waitForQuery = (
  { running: name, color }: Running,
  ask: (
    heading: Message,
    body: string,
    action: string,
    cancel: string,
  ) => Promise<boolean> = confirmChange,
) =>
  ask(
    color
      ? { html: `A query is running on${mention({ name, settings: { color } })}` }
      : `A query is running on ${name}`,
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
  usage = false,
  usageFailed = false,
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
  <div class="lined"><b>Version</b><small>${escapeName(version)}</small></div></div>
  ${warning || failed ? `<div class="warning${failed ? " failure" : ""}" role="alert">${alertTriangleIcon}<span>${failed ? "Changes couldn’t be saved. Try again." : warning}</span></div>` : ""}
  ${usageCard(usage, usageFailed)}</div>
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
) {
  let last = "",
    live = true,
    busy = false,
    usageFailed = false,
    failed = false,
    reading = false;
  const find = (selector: string) => main.querySelector<HTMLButtonElement>(selector)!;
  function exit(callback: () => void) {
    if (busy) return;
    live = false;
    clearInterval(timer);
    callback();
  }
  async function act(operation: "disable" | "permission" | "restart" | "retry") {
    if (busy) return;
    busy = true;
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
      main.inert = true;
      const reply = (await window.__TAURI__.core.invoke("shell", {
        action: "serviceAction",
        operation,
      })) as Service | Running;
      failed = false;
      if ("running" in reply) await waitForQuery(reply);
    } catch {
      failed = true;
    } finally {
      main.inert = false;
      busy = false;
      void refresh(true);
    }
  }
  async function refresh(focus = false) {
    if (!live || busy || reading) return;
    reading = true;
    try {
      const { state, downloading, usage } = await serviceStatus().catch(
        (): Service => ({ state: "unavailable" }),
      );
      if (!live || busy) return;
      const html = serviceSheet(state, version, failed, downloading, usage, usageFailed);
      if (html === last && !focus) return;
      const index = Array.from(main.querySelectorAll("button")).indexOf(
        document.activeElement as HTMLButtonElement,
      );
      last = html;
      const switchFocused = document.activeElement?.matches(".usage .switch");
      main.innerHTML = html;
      usageSettings(main, async (save) => {
        busy = true;
        const toggle = main.querySelector<HTMLInputElement>(".usage .switch")!;
        toggle.disabled = true;
        try {
          await save;
          usageFailed = false;
        } catch {
          usageFailed = true;
        } finally {
          toggle.disabled = false;
          toggle.focus();
          busy = false;
          last = "";
          void refresh();
        }
      });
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
          ? find(".usage .switch")
          : main.querySelectorAll("button")[index]
      )?.focus();
      if (restart && canManageAgents(state)) void act("restart");
      restart = false;
    } finally {
      reading = false;
    }
  }
  const timer = setInterval(() => void refresh(), 1000);
  void refresh(true);
}
