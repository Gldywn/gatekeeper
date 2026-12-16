import { escapeName } from "../../plugin/src/html";
import { alertTriangleIcon, checkIcon, gearIcon, shieldCheckIcon } from "../../plugin/src/icons";
import { confirmChange } from "./profile";
import { heading } from "./setup";

type Service = { state: "running" | "stopped" | "busy" | "permission" | "unavailable" };
export const serviceStatus = () =>
  window.__TAURI__.core.invoke("shell", { action: "service" }) as Promise<Service>;

export function serviceSheet(state: Service["state"], version: string, failed = false) {
  const permission = state === "permission";
  const blocked = state === "busy" || state === "unavailable";
  const status = permission
    ? "Needs approval"
    : blocked
      ? "Unavailable"
      : state === "running"
        ? "Running"
        : "Stopped";
  const warning = permission
    ? "Allow Gatekeeper to run in the background in System Settings."
    : state === "busy"
      ? "The queue is busy."
      : "";
  return `<section class="sheet flow servicebox" aria-labelledby="heading" data-state="${state}">${heading("Settings", gearIcon)}
  <div class="flowbody"><div class="tabs"><button type="button" disabled aria-pressed="true">Service</button><button type="button" class="agents" ${state === "running" || permission ? "" : "disabled"}>Agents</button></div>
  <div class="bunch"><div class="lined">${shieldCheckIcon}<div><b>Gatekeeper service</b><small>${state === "running" ? `<span class="good">${checkIcon}${status}</span>` : `<span class="risk">${status}</span>`}</small></div>
  <button type="button" class="plain control">${permission ? "Open System Settings" : blocked ? "Try again" : "Restart"}</button></div>
  <div class="lined"><b>Version</b><small>${escapeName(version)}</small></div></div>
  ${warning || failed ? `<div class="warning${failed ? " failure" : ""}" role="alert">${alertTriangleIcon}<span>${failed ? "Changes couldn’t be saved. Try again." : warning}</span></div>` : ""}</div>
  <footer>${permission ? "" : `<button type="button" class="plain danger" ${state === "stopped" && !failed ? "disabled" : ""}>Disable</button>`}<button type="button" class="plain done">Done</button></footer></section>`;
}

export function service(
  main: HTMLElement,
  version: string,
  agents: () => void,
  close: () => void,
  restart = false,
) {
  let last = "",
    live = true,
    busy = false,
    failed = false,
    reading = false;
  const find = (selector: string) => main.querySelector<HTMLButtonElement>(selector)!;
  function exit(callback: () => void) {
    if (busy) return;
    live = false;
    clearInterval(timer);
    callback();
  }
  async function act(state: Service["state"], disable = false) {
    if (busy) return;
    busy = true;
    const operation = disable
      ? "disable"
      : state === "permission"
        ? "permission"
        : state === "running"
          ? "restart"
          : "retry";
    try {
      if (
        disable
          ? !(await confirmChange(
              "Disable the service?",
              "Agents won’t be able to send requests to this app. The service won’t start at login.",
              "Disable",
            ))
          : state === "running" &&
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
      })) as Service & { running?: string };
      failed = false;
      if (reply.running)
        await confirmChange(
          `A query is running on ${reply.running}`,
          "Wait for it to finish before restarting Gatekeeper.",
          "OK",
          "",
        );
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
      const { state } = await serviceStatus().catch(() => ({ state: "unavailable" as const }));
      if (!live || busy) return;
      const html = serviceSheet(state, version, failed);
      if (html === last && !focus) return;
      const index = Array.from(main.querySelectorAll("button")).indexOf(
        document.activeElement as HTMLButtonElement,
      );
      last = html;
      main.innerHTML = html;
      find(".close").onclick = find(".done").onclick = () => exit(close);
      find(".agents").onclick = () => exit(agents);
      find(".control").onclick = () => act(state);
      if (find(".danger")) find(".danger").onclick = () => act(state, true);
      (focus ? find(".control") : main.querySelectorAll("button")[index])?.focus();
      if (restart && state === "running") find(".control").click();
      restart = false;
    } finally {
      reading = false;
    }
  }
  const timer = setInterval(() => void refresh(), 1000);
  void refresh(true);
}
