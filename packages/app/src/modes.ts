import type { AccessMode } from "@gatekeeper/shared";
import { rank } from "../../sql/src/risk";
import { escapeName, relAge } from "../../ui/src/html";
import {
  alertTriangleIcon,
  checkIcon,
  helpCircleIcon,
  pencilIcon,
  shieldCheckIcon,
  trashIcon,
  xIcon,
} from "../../ui/src/icons";
import { autoIcon } from "../../ui/src/render/auto";
import { connectionName, description } from "../../ui/src/render/connection";
import { sqlBody, UNREAD_SENTENCE } from "../../ui/src/render/queue";
import { setText } from "./appearance";
import { type ConnectionFailure, connectionError } from "./controls";
import { databases } from "./databases";
import { signal } from "./motion";
import { confirmChange, type Profile } from "./profile";
import { identity } from "./rail";
import type { Snapshot } from "./review";
import { concernsCertificate, statusHtml } from "./trust";

export type ConnectionMode = {
  window?: Profile["window"];
  activation?: string;
  profileId: string;
  destinationRevision: string;
  mode: AccessMode;
  generation: string;
  offer: number;
  checking?: boolean;
  opening?: string;
  rejected?: boolean;
  age?: number | null;
  databaseReadOnly?: boolean | null;
  failures?: number;
  cause?: ConnectionFailure["cause"];
  retry?: number;
};
export function updateWindowAccess(profile: Profile, modes?: ConnectionMode[]) {
  const access = modes?.find(
    (m) =>
      m.profileId === profile.profileId && m.destinationRevision === profile.destinationRevision,
  )?.window;
  if (access && (access.activation !== profile.activation || access.editId !== profile.editId))
    return;
  if (JSON.stringify(profile.window) !== JSON.stringify(access)) profile.window = access;
}
export const modeDescription = "Which statements can run once you approve.";
const modeNames = { read: "Read", write: "Write", destructive: "Destructive" };
const icons = { read: shieldCheckIcon, write: pencilIcon, destructive: trashIcon };
const lock =
  '<svg viewBox="0 0.75 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>';
const chevrons =
  '<svg viewBox="0 0 14 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.7 6 3.3-3.3L10.3 6M3.7 10l3.3 3.3 3.3-3.3"/></svg>';
export const helpAuto =
  '<button type="button" class="help-auto" aria-label="About Auto mode">' +
  helpCircleIcon +
  "</button>";

function popup(
  trigger: HTMLButtonElement,
  pop: HTMLElement,
  position: (keyboard: boolean) => void,
) {
  trigger.setAttribute("aria-expanded", "false");
  const close = () => {
    pop.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("focusin", outside, true);
    document.removeEventListener("keydown", key, true);
    window.removeEventListener("resize", close);
  };
  function outside(event: Event) {
    if (
      !trigger.isConnected ||
      (!trigger.contains(event.target as Node) && !pop.contains(event.target as Node))
    )
      close();
  }
  function key(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type === "search" &&
      event.target.value
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.target.value = "";
      event.target.dispatchEvent(new Event("input"));
      return;
    }
    event.stopPropagation();
    event.preventDefault();
    close();
    trigger.focus({ preventScroll: true });
  }
  trigger.onclick = (event) => {
    if (!pop.hidden) return close();
    pop.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    position(event.detail === 0);
  };
  return close;
}

export function protection(profile: Pick<Profile, "readOnly">, current?: ConnectionMode) {
  if (profile.readOnly !== false) return "Read-only connection is on.";
  if (current?.databaseReadOnly) return "This database only allows reads.";
}
export function explain(trigger: HTMLButtonElement, reason?: ReturnType<typeof protection>) {
  const pop = document.createElement("span");
  pop.className = `mode-help ${reason ? "locked" : "explain"}`;
  pop.hidden = true;
  pop.innerHTML = reason
    ? `<p><i>${lock}</i>${reason}</p>`
    : `<strong><i>${autoIcon}</i>Auto mode</strong><p>Auto mode only approves reads. Write and Destructive always need your approval.</p>`;
  trigger.after(pop);
  popup(trigger, pop, () => {
    const r = trigger.getBoundingClientRect(),
      center = r.left + r.width / 2;
    const left = Math.min(
      window.innerWidth - pop.offsetWidth - 9,
      Math.max(9, center - pop.offsetWidth / 2),
    );
    pop.style.left = `${Math.round(left)}px`;
    const anchor = trigger.closest(".auto-tools") ?? trigger;
    pop.style.top = `${anchor.getBoundingClientRect().bottom}px`;
  });
}

function modal(title: string, body: string, action: string, danger: boolean, request: object) {
  const t = document.createElement("template");
  t.innerHTML = body;
  const answer = confirmChange(title, t.content, action);
  const dialog = document.querySelector<HTMLDialogElement>(
    "dialog.confirm-change[open]:last-of-type",
  )!;
  dialog.classList.add("proposal-modal");
  const button = dialog.querySelector<HTMLButtonElement>("[value=yes]")!;
  button.classList.toggle("danger", danger);
  button.dataset.gesture = JSON.stringify(request);
  return { dialog, button, answer };
}
function arm(p: Profile, m: AccessMode, auto: boolean, modeRequest: object) {
  const danger = m === "destructive";
  const title = `Enable ${modeNames[m]} Mode`;
  const explanation = danger
    ? "Destructive mode lets you approve <code>DELETE</code>, <code>DROP</code>, <code>TRUNCATE</code> and other data-changing statements. Creating a table or index also requires Destructive mode."
    : "Write mode lets you approve <code>INSERT</code> and <code>UPDATE</code> statements. Each still runs only on your one-click approval, one at a time.";
  const notice = auto
    ? `${danger ? "Destructive statements" : "Writes"} always wait for you. Auto mode only approves reads.`
    : danger
      ? "Write and Destructive always need your approval."
      : "";
  const challenge = danger
    ? `<label class="typed">Type the database name to confirm.<input type="text" spellcheck="false" autocomplete="off" placeholder="${escapeName(p.database)}"></label>`
    : "";
  const body = `<div class="arm-context">${identity(p)}</div><p>${explanation}</p>${notice ? `<p class="privacy">${notice}</p>` : ""}${challenge}`;
  const request = { ...modeRequest, challenge: danger ? "" : undefined };
  const { dialog, button, answer } = modal(title, body, title, danger, request);
  if (danger) {
    const field = dialog.querySelector("input")!;
    button.disabled = true;
    field.oninput = () => {
      request.challenge = field.value;
      button.dataset.gesture = JSON.stringify(request);
      button.disabled = !field.value.trim() || field.value !== p.database;
    };
    field.focus();
  }
  return { dialog, answer, request };
}

export function confirmRun(
  p: Profile,
  mode: AccessMode,
  sql: string,
  request: Record<string, unknown>,
) {
  const editing = mode !== "read";
  const body = `<div class="run-facts arm-context">${identity(p)}</div>
  <div class="unread-alert" role="alert">${alertTriangleIcon}<span>${UNREAD_SENTENCE}<span>${editing ? "It can change or delete data." : "It will run read-only."}</span></span></div>
  <div class="run-sql"><div class="run-mode">Execution mode<span class="mode-badge" data-chosen="${mode}">${icons[mode]}${modeNames[mode]}</span></div><pre dir="ltr">${sqlBody(sql, true, "postgresql")}</pre></div>${request.withoutAutoStop ? '<p class="privacy">Auto-stop is off for this query.</p>' : ""}`;
  return modal("Run this statement?", body, "Run statement", editing, request);
}

export function connectionControls(
  panel: HTMLElement,
  profile: Profile,
  edit: (retest?: boolean) => void,
  refresh: () => void,
) {
  const { profileId, destinationRevision } = profile;
  const context = { profileId, destinationRevision };
  const send = (request: object) => command(request).finally(refresh);
  const status = connectionStatus(panel, profile, edit, send, refresh);
  let dialog: HTMLDialogElement | undefined;
  return (state: Snapshot) => {
    const current = state.modes?.find(
      (m) => m.profileId === profileId && m.destinationRevision === destinationRevision,
    );
    const ready = state.ready.includes(profileId);
    status(
      current,
      ready,
      state.reviews.some((row) => row.profileId === profileId && !!row.startedAt),
      state.lost?.find((l) => l.id === profileId),
    );
    const mode = current?.mode ?? "read";
    const reason = protection(profile, current);
    const disabled = !ready || !!current?.window?.needs || current?.databaseReadOnly !== false;
    const needsConnection =
      current &&
      !reason &&
      (current.window?.needs === "connect" ||
        (!current.window?.needs && connectionMark(current, ready) === "off"));
    const auto = !!state.automatic?.includes(profileId);
    const key = JSON.stringify([
      mode,
      reason,
      disabled,
      current?.generation,
      auto,
      profile.window,
      needsConnection,
    ]);
    for (const group of panel.querySelectorAll<HTMLElement>(".quick")) {
      if (group.dataset.key === key) continue;
      const focused = group.contains(document.activeElement);
      if (group.dataset.key) dialog?.close();
      group.dataset.key = key;
      group.dataset.chosen = mode;
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", "Execution mode");
      const inline = group.classList.contains("inline");
      if (inline) {
        const row = group.closest(".execution")!;
        row.querySelector(".set-desc")!.textContent = reason ?? modeDescription;
        row.querySelector(".mode-connect")?.remove();
        if (needsConnection) {
          const note = document.createElement("div");
          note.className = "mode-connect";
          const label = document.createElement("span");
          label.className = "set-desc";
          note.append(
            label,
            connectionAction(profile, label, "Connect to change the execution mode."),
          );
          row.append(note);
        }
      }
      if (reason) {
        group.innerHTML = `<button data-mode-trigger><span>Read</span>${lock}</button>`;
        const trigger = group.querySelector("button")!;
        trigger.setAttribute("aria-label", `Read. ${reason}`);
        explain(trigger, reason);
        if (focused) trigger.focus({ preventScroll: true });
        continue;
      }
      if (!inline || !group.querySelector("[data-choose]")) {
        const options = Object.entries(modeNames)
          .map(([m, name]) => {
            const symbol = inline ? icons[m as AccessMode] : m === mode ? checkIcon : "";
            return `<button data-choose="${m}" aria-label="${name}"><span class="mode-symbol">${symbol}</span><span class="mode-label">${name}</span></button>`;
          })
          .join("");
        group.innerHTML = inline
          ? options
          : `<button data-mode-trigger ${disabled ? "disabled" : ""}><span>${modeNames[mode]}</span>${chevrons}</button><div class="mode-sheet" role="group" aria-label="Execution mode" hidden>${options}</div>`;
      }
      const trigger = group.querySelector<HTMLButtonElement>("[data-mode-trigger]");
      const sheet = group.querySelector<HTMLElement>(".mode-sheet");
      const close =
        trigger && sheet
          ? popup(trigger, sheet, () =>
              sheet
                .querySelector<HTMLButtonElement>("[aria-pressed=true]")
                ?.focus({ preventScroll: true }),
            )
          : undefined;
      const choices = Array.from(group.querySelectorAll<HTMLButtonElement>("[data-choose]"));
      if (focused && !group.contains(document.activeElement))
        (trigger ?? choices.find((c) => c.dataset.choose === mode))?.focus({ preventScroll: true });
      group.onkeydown = (e) => {
        if (sheet?.hidden || !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key))
          return;
        e.preventDefault();
        const dir = ["ArrowDown", "ArrowRight"].includes(e.key) ? 1 : -1;
        choices[
          (choices.indexOf(document.activeElement as HTMLButtonElement) + dir + choices.length) %
            choices.length
        ].focus();
      };
      for (const option of choices) {
        const next = option.dataset.choose as AccessMode;
        option.setAttribute("aria-pressed", String(next === mode));
        option.disabled = disabled;
        delete option.dataset.gesture;
        const request = {
          action: "mode",
          ...context,
          mode: next,
          expected: next === "read" ? undefined : current?.generation,
        };
        const raise = rank(next) > rank(mode);
        if (!raise && next !== mode) option.dataset.gesture = JSON.stringify(request);
        option.onclick = async (e) => {
          close?.();
          trigger?.focus({ preventScroll: true });
          if (!group.isConnected || e.detail > 1 || next === mode || disabled) return;
          if (raise) {
            const confirmation = arm(profile, next, auto, request);
            dialog = confirmation.dialog;
            if (!(await confirmation.answer) || !group.isConnected || group.dataset.key !== key)
              return;
            return send(confirmation.request);
          }
          await send(request);
        };
      }
    }
  };
}
const failure = '<path d="M7 3.55V7.45" stroke-width="1.85"/><circle cx="7" cy="10.25" r="1.03"/>';
const marks = {
  off: '<g transform="translate(-.14 .2) rotate(40 7 7)"><path d="M5.28 2.75v2.7m3.44-2.7v2.7M7 9v2.22" stroke-width="1.45"/><path d="M3.55 5.03h6.9v1A3.1 3.1 0 0 1 7.3 9.18h-.6a3.1 3.1 0 0 1-3.15-3.15Z" fill="currentColor" stroke-width=".58"/></g>',
  ok: '<path d="m3.4 7 2.45 2.55 5.1-5.3" stroke-width="1.75"/>',
  one: failure,
  two: failure,
  three: failure,
  lost: '<path d="m4.2 4.2 5.6 5.6m0-5.6-5.6 5.6" stroke-width="1.65"/>',
  start: [3.5, 7, 10.5].map((x) => `<circle cx="${x}" cy="7" r=".95"/>`).join(""),
};
const digits: Record<number, string> = {
  3: "M4.98 5.1C5.13 3.17 9.05 3.04 9.05 5.22C9.05 6.35 8.15 6.81 6.75 6.81M6.75 6.81C8.3 6.81 9.2 7.24 9.2 8.55C9.2 10.96 5.02 10.93 4.77 8.83",
  2: "M4.94 5.36C5.03 3.06 9.08 3.02 9.08 5.33C9.08 7.25 5.24 7.79 4.93 10.04H9.18",
  1: "M5.5 5.32Q6.85 5.13 7.52 3.87V10.11",
};
function badge(state: keyof typeof marks, count = 0) {
  const seconds = state === "lost" && count;
  const face = seconds
    ? '<path stroke-width="1.55" transform="translate(' +
      (count === 1 ? "1.08" : ".1") +
      ' 0)" d="' +
      digits[count] +
      '"/><path transform="translate(' +
      (count === 1 ? "-.32" : "0") +
      ' 0)" stroke-width="1.36" d="M14.96 6.16c-.44-1.2-3.38-1.16-3.38.28 0 1.5 3.54.67 3.54 2.53 0 1.54-3.13 1.69-3.73.23"/>'
    : marks[state];
  return (
    '<span class="gem" data-mark="' +
    state +
    '" ' +
    (seconds ? `data-seconds="${count}s" ` : "") +
    'aria-hidden="true"><svg viewBox="0 0 ' +
    (seconds ? 20 : 14) +
    ' 14">' +
    face +
    "</svg></span>"
  );
}

const power =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true"><path d="M12 2v10m-5.8-7a9 9 0 1 0 11.6 0"/></svg>';
const titles = {
  ok: "Last check passed",
  one: "Last check failed",
  two: "2 checks failed in a row",
  three: "3 checks failed in a row",
  lost: "Connection lost.",
  off: "Disconnected",
  start: "Connecting…",
};
async function command(request: object) {
  try {
    await window.__TAURI__.core.invoke("shell", request);
  } catch {
    console.warn("Connection or approval authority changed");
  }
}
const connectRequest = (profile: Profile) => ({
  action: "connect",
  profileId: profile.profileId,
  destinationRevision: profile.destinationRevision,
  window: profile.window,
});

export function connectionAction(profile: Profile, label: HTMLElement, message: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn connect";
  const access = profile.window;
  label.role = "status";
  if (access?.needs === "edit" || access?.needs === "retry") {
    label.textContent = connectionError(
      access.needs === "edit" ? "login" : (access.cause ?? "unknown"),
      profile,
    );
    button.className = "plain connect";
    button.textContent = "Edit connection";
    button.onclick = () =>
      button.dispatchEvent(new CustomEvent("editconnection", { bubbles: true, detail: profile }));
  } else if (access?.needs === "opening" || !access) {
    label.textContent = access ? titles.start : "Unavailable";
    button.hidden = true;
  } else {
    label.textContent = message;
    button.disabled = access.needs === "closing";
    const request = connectRequest(profile);
    button.dataset.gesture = JSON.stringify(request);
    button.innerHTML = `${power}Connect`;
    button.onclick = async () => {
      if (profile.window !== access || !button.isConnected) return;
      button.disabled = true;
      await command(request);
      button.disabled = false;
      window.dispatchEvent(new Event("changed"));
    };
  }
  return button;
}

export function connectionMark(
  mode: ConnectionMode | undefined,
  ready: boolean,
  seconds?: number | null,
) {
  if (mode?.rejected || mode?.window?.needs === "edit" || seconds === null) return "lost";
  if (mode?.retry !== undefined || seconds != null)
    return mode?.checking || mode?.retry === 0 || seconds === 0 ? "start" : "lost";
  if (!ready || mode?.age == null)
    return mode?.checking || mode?.window?.needs === "opening" ? "start" : "off";
  return (["ok", "one", "two", "three"] as const)[mode?.failures ?? 0];
}
export function nextCheck(age: number) {
  return age >= 15 ? "Checking again shortly." : `Checking again in ${15 - age}s.`;
}
function connectionStatus(
  panel: HTMLElement,
  p: Profile & { label?: string },
  edit: (retest?: boolean) => void,
  send: (request: object) => Promise<void>,
  refresh: () => void,
) {
  const trigger = panel.querySelector<HTMLButtonElement>(".bar .inspect")!;
  trigger.setAttribute("aria-controls", "details");
  function fitTag() {
    if (!trigger.isConnected) return observer.disconnect();
    trigger.classList.remove("ct-wide");
    const chip = trigger.querySelector<HTMLElement>(".ct-pair");
    if (!chip) return;
    const name = chip.querySelector<HTMLElement>(".ct-name")!;
    if (
      name.clientWidth < Math.min(40, name.scrollWidth) ||
      chip.scrollWidth > chip.clientWidth + 1
    )
      trigger.classList.add("ct-wide");
  }
  const observer = new ResizeObserver(fitTag);
  observer.observe(panel);
  let tag = p.tag,
    letters = p.label;
  fitTag();
  let lastFace = "";
  let recovering = false;
  const emblem = document.createElement("i");
  emblem.className = "emblem";
  trigger.querySelector(".mini-cell")!.append(emblem);
  const pop = document.createElement("section");
  pop.id = "details";
  pop.hidden = true;
  pop.setAttribute("aria-label", "Database");
  trigger.after(pop);
  let facts = () => {};
  let tick: ReturnType<typeof setInterval>;
  const picker = databases(pop, p, refresh);
  const close = popup(trigger, pop, (keyboard) => {
    const rect = trigger.getBoundingClientRect();
    pop.style.left = `${rect.left}px`;
    const top = trigger.classList.contains("ct-wide")
      ? trigger.closest(".bar")!.getBoundingClientRect().bottom
      : rect.bottom;
    pop.style.top = `${top}px`;
    pop.style.maxHeight = `${innerHeight - top - 12}px`;
    void picker.load(keyboard);
    // A countdown somebody reads moves every second, whatever the host has to say.
    clearInterval(tick);
    tick = setInterval(
      () => (pop.hidden || !pop.isConnected ? clearInterval(tick) : facts()),
      1000,
    );
  });
  return (
    mode: ConnectionMode | undefined,
    ready: boolean,
    running: boolean,
    loss?: { seconds: number | null },
  ) => {
    // A shared edit can change the tag or initials without replacing the open request.
    if (tag !== p.tag || letters !== p.label) {
      tag = p.tag;
      letters = p.label;
      trigger.querySelector(".destination")!.outerHTML = identity(p);
      trigger.querySelector(".mini-cell")!.append(emblem);
      delete pop.dataset.mark;
      fitTag();
    }
    const state = connectionMark(mode, ready, loss?.seconds);
    const lost = state === "lost",
      live = !lost && state !== "start" && state !== "off";
    const seconds =
      mode?.rejected || loss?.seconds === null ? 0 : Math.min(3, mode?.retry ?? loss?.seconds ?? 3);
    const retry = seconds ? `Retrying in ${seconds} s` : "";
    const cause =
      mode?.cause && (lost || (live && state !== "ok")) ? connectionError(mode.cause, p) : "";
    trigger.setAttribute(
      "aria-label",
      description(p) +
        ", " +
        p.database +
        ", " +
        (live ? "Connected, " : "") +
        titles[state] +
        (cause ? ` ${cause}` : "") +
        (lost && retry ? ` ${retry}` : ""),
    );
    const face = badge(state, seconds);
    if (lastFace !== face) {
      emblem.innerHTML = face;
      lastFace = face;
      if (state !== "ok") emblem.removeAttribute("data-lit");
      if (recovering && state === "ok") signal(emblem, "ring");
      recovering = lost || (recovering && state === "start");
    }
    const attempt = mode?.opening ?? "";
    const scope = JSON.stringify(p.window ?? null);
    const paused = live && mode?.window?.needs === "connect";
    if (
      pop.dataset.mark !== state ||
      pop.dataset.scope !== scope ||
      pop.dataset.attempt !== attempt ||
      pop.dataset.cause !== cause
    ) {
      pop.dataset.scope = scope;
      pop.dataset.cause = cause;
      pop.dataset.attempt = attempt;
      if (pop.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      pop.dataset.mark = state;
      const action =
        state === "off"
          ? "Connect"
          : state === "start"
            ? "Cancel"
            : lost
              ? "Edit connection"
              : "Disconnect";
      const glyph = state === "start" ? xIcon : lost ? pencilIcon : power;
      const result = `<div class="probe-result"><strong>${titles[state]}</strong>${live ? "<time></time>" : ""}</div>`;
      const last = lost
        ? '<div class="check-line"><span>Last check failed</span><time></time></div>'
        : "";
      const timer = live || lost ? '<div class="upcoming" role="timer"></div>' : "";
      const pencil = lost
        ? ""
        : `<button class="link-command edit-name" aria-label="Edit connection" title="Edit connection">${pencilIcon}</button>`;
      const name = `<div class="full-name ct-facts"><strong>${connectionName(p)}</strong><code>${escapeName(p.database)}</code>${pencil}</div>`;
      const reason = cause ? `<div class="check-line">${escapeName(cause)}</div>` : "";
      const own = lost ? "" : statusHtml(p);
      pop.innerHTML = `${name}<div class="reading"><span class="large">${badge(state)}</span><div class="probe-facts">${result}${last}${reason}${timer}${own}</div></div>${live && !paused ? '<div class="db-group"></div>' : ""}<div class="probe-foot"><button class="link-command">${glyph}${action}</button></div>`;
      if (!pop.hidden) void picker.load(false);
      const command = pop.querySelector<HTMLButtonElement>(".probe-foot button")!;
      if (paused) {
        const resume = document.createElement("button");
        resume.className = "link-command";
        resume.innerHTML = `${power}Connect`;
        const request = connectRequest(p);
        resume.dataset.gesture = JSON.stringify(request);
        resume.onclick = () => void send(request);
        command.before(resume);
      }
      const editing = pop.querySelector<HTMLButtonElement>(".edit-name");
      if (editing)
        editing.onclick = () => {
          close();
          edit();
        };
      const request = attempt
        ? { action: "cancelOpening", attempt }
        : {
            ...connectRequest(p),
            action: state === "off" ? "connect" : "disconnect",
          };
      if (state === "off") {
        command.disabled = !p.window || p.window.needs === "closing";
        command.dataset.gesture = JSON.stringify(request);
      }
      command.onclick = () => {
        close();
        trigger.focus({ preventScroll: true });
        if (lost || loss?.seconds === null) edit(concernsCertificate(mode?.cause));
        else void send(request);
      };
    }
    picker.busy(running);
    const since = Date.now() - 1000 * (mode?.age ?? 0);
    facts = () => {
      const age = Math.floor((Date.now() - since) / 1000);
      setText(pop.querySelector("time"), mode?.age == null ? "" : relAge(since));
      setText(pop.querySelector(".upcoming"), lost ? retry : nextCheck(age));
    };
    facts();
  };
}
