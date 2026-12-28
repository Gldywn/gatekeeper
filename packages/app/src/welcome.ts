import type { Rules } from "../../service/src/marks";
import { chevronRight, clockIcon, keyIcon, schemaIcon } from "../../ui/src/icons";
import { mention } from "../../ui/src/render/connection";
import { failure, heading, setupStep } from "./appearance";
import { destination, invoke, standardChecks } from "./permissions";
import type { Profile } from "./profile";
import { connectionContext } from "./rail";
import { canManageAgents, serviceStatus } from "./service";
import {
  dismissSchema,
  durationLabel,
  durations,
  limitDescription,
  type Settings,
  saveSettings,
} from "./settings";
import { setup } from "./setup";

// An import returns one directory for all additions and selects only the first.
export function newConnections(before: Profile[], after: Profile[]) {
  const known = new Set(before.map((p) => p.profileId));
  return after.filter((p) => !known.has(p.profileId));
}

async function saveStep(main: HTMLElement, write: () => Promise<unknown>, next: () => void) {
  if (main.inert) return;
  const focus = main.querySelector<HTMLElement>(":focus");
  main.inert = true;
  try {
    await write();
  } catch {
    const footer = main.querySelector("footer")!;
    if (!footer.querySelector("[role=alert]")) footer.insertAdjacentHTML("afterbegin", failure);
    footer.querySelector<HTMLElement>("[role=alert]")!.hidden = false;
    main.inert = false;
    (focus ?? footer.querySelector<HTMLElement>(".keep")!).focus();
    return;
  }
  main.inert = false;
  if (main.isConnected) next();
}

export function chooseSchema(
  main: HTMLElement,
  profile: Profile,
  close: () => void,
  next: () => void,
  step?: "first" | "back",
) {
  const header = heading("Schema access", {
    mark: `<span class="toolmark">${schemaIcon}</span>`,
    context: connectionContext(profile),
  });
  main.innerHTML = `<section class="sheet flow catalog first-step schema-step" aria-labelledby="heading">${header}
    <div class="flowbody">
      <div class="safe">${seal(structure)}<h1 id="subject">Share the structure of${mention(profile, "?")}</h1>
      <p id="meaning">Authorized agents can check the actual table and column names to write correct queries. No rows are shared.</p>
      <p id="without">Without access, some features are limited and agents may write less accurate queries.</p></div>
      <div class="presets" role="radiogroup" aria-labelledby="subject" aria-describedby="meaning without">
        <label><input type="radio" name="schema" value="on">Enable <span class="set-rec">Recommended</span></label>
        <label><input type="radio" name="schema" value="off">Disable</label>
      </div>
    </div></section>`;
  main.querySelector<HTMLButtonElement>(".close")!.onclick = close;
  const group = main.querySelector<HTMLElement>("[role=radiogroup]")!;
  const button = setupStep(main, step ? 1 : null, () => {
    const choice = group.querySelector<HTMLInputElement>(":checked");
    if (!choice) return;
    const schemaAccess = choice.value === "on";
    void saveStep(
      main,
      async () => {
        // Even Disable must advance past the unanswered state in the same save.
        if (profile.settings.setupStep === 1)
          await saveSettings(profile, { schemaAccess, setupStep: 2 });
        else if (schemaAccess !== profile.settings.schemaAccess)
          await saveSettings(profile, { schemaAccess });
        if (!schemaAccess)
          await dismissSchema(profile).catch(() =>
            console.warn("Could not dismiss Schema access suggestion"),
          );
      },
      next,
    );
  });
  button.disabled = step !== "back";
  group.onchange = () => {
    button.disabled = false;
    const alert = main.querySelector<HTMLElement>("footer [role=alert]");
    if (alert) alert.hidden = true;
  };
  const focus = group.querySelector<HTMLInputElement>(
    step === "back" && !profile.settings.schemaAccess ? "[value=off]" : "[value=on]",
  )!;
  focus.checked = step === "back";
  focus.focus();
}

const structure =
  '<g stroke="url(#seal-top)" fill="none" stroke-width="2.4"><rect x="-12" y="-14" width="24" height="23" rx="3"/><path d="M-12 -6h24M-4 -6V9M-12 1.5h24"/></g>';
const clock =
  '<g stroke="url(#seal-top)" fill="none" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"><circle cy="-2" r="13"/><path d="M0 -10v8l5 3"/></g>';
const check =
  '<path d="m-11 0 8 8 15-17" stroke="url(#seal-top)" stroke-width="4.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>';

const seal = (glyph: string) =>
  `<svg class="seal" viewBox="-150 -52 300 104" aria-hidden="true"><defs><linearGradient id="seal-top" x2="0.25" y2="1"><stop stop-color="#fff3c6"/><stop offset="1" stop-color="#dc8f2f"/></linearGradient><linearGradient id="seal-face" x2="0.65" y2="1"><stop stop-color="#ffdc8c"/><stop offset="1" stop-color="#bd7423"/></linearGradient><path id="seal-crest" d="M0 -34 29 -21 V-2 Q28 20 0 35 Q-28 20 -29 -2 V-21Z"/></defs>${[
    -1, 1,
  ]
    .map(
      (side) =>
        `<g transform="scale(${side} 1)"><use href="#cell" x="48" color="#ffca70" fill-opacity=".08" stroke-opacity=".28"/><g color="#ddddf2" fill-opacity=".04" stroke-opacity=".12"><use href="#cell" x="79"/><use href="#cell" x="63.5" y="27"/><use href="#cell" x="63.5" y="-27"/><use href="#cell" x="110" opacity=".45"/><use href="#cell" x="94.5" y="-27" opacity=".48"/><use href="#cell" x="94.5" y="27" opacity=".48"/></g></g>`,
    )
    .join(
      "",
    )}<use href="#seal-crest" fill="url(#seal-face)" stroke="url(#seal-top)" stroke-width="2"/><path d="M0 -33 28 -21 0 -7 -28 -21Z" fill="#fff1b5" opacity=".55"/><path d="M0 34V-7L28 -21V-2Q27 19 0 34" fill="#9e5708" opacity=".25"/><use href="#seal-crest" transform="scale(.81)" fill="#28190a" opacity=".84" stroke="#ffe697"/>${glyph}</svg>`;

export function welcome(
  main: HTMLElement,
  profile: Profile,
  close: () => void,
  edit: (back: () => void, next: () => void) => void,
  automatic: () => boolean,
  unavailable: () => void,
  start: 1 | 2 | 3,
  refresh: () => void,
) {
  const find = (s: string) => main.querySelector<HTMLButtonElement>(s)!;
  let minutes = profile.settings.autoStopMinutes ?? 0;
  let previous = () => permissions();
  let agentPage: HTMLElement | undefined;

  function page(timer: boolean, title: string, message: string, action: string, next: () => void) {
    const header = heading(timer ? "Time limit" : "Permissions", {
      mark: `<span class="toolmark">${timer ? clockIcon : keyIcon}</span>`,
      context: connectionContext(profile),
      back: timer ? "Permissions" : "Schema access",
    });
    main.innerHTML = `<section class="sheet flow catalog first-step ${timer ? "auto-stop" : "permissions-step"}" aria-labelledby="heading">${header}
    <div class="flowbody"><div class="safe">${seal(timer ? clock : check)}<h1 id="subject">${title}</h1><p id="meaning" aria-live="polite">${message}</p></div>${action}</div></section>`;
    find(".close").onclick = close;
    setupStep(main, timer ? 3 : 2, next).focus();
  }
  function schema(step: "first" | "back") {
    chooseSchema(
      main,
      profile,
      close,
      () => {
        refresh();
        permissions(step === "back" ? "schema" : undefined);
      },
      step,
    );
  }
  function permissions(returning?: "tables" | "schema") {
    page(
      false,
      "Default permissions applied",
      automatic()
        ? standardChecks
        : "We recommend <strong>Auto mode</strong> to run eligible reads without your approval.",
      `<div class="manual-choice"><button type="button" class="manual" aria-describedby="hint">Edit permissions${chevronRight}</button><p id="hint">Adjust permissions as you go or ask&nbsp;a&nbsp;connected agent to suggest changes.</p></div>`,
      duration,
    );
    const button = find(".manual");
    button.onclick = tables;
    find(".back").onclick = () => schema("back");
    if (returning === "tables") button.focus();
    if (returning || start !== 1) {
      const title = find("h1");
      void invoke<Rules>({ kind: "rules", ...destination(profile) })
        .then((rules) => {
          if (rules.marks.length) title.textContent = "Permissions saved";
        })
        .catch(() => {
          title.textContent = "Permissions";
        });
    }
  }
  function tables() {
    edit(() => permissions("tables"), duration);
  }
  function save(change: Partial<Settings>, next: () => void) {
    return saveStep(main, () => saveSettings(profile, change), next);
  }
  function duration() {
    const source = main.querySelector<HTMLElement>(".welcome:not(.setup,.auto-stop)");
    if (source) {
      const body = find(".flowbody");
      const scroll = body.scrollTop;
      // A detached catalog can't paint the result of an unfinished load.
      previous =
        body.ariaBusy === "true"
          ? tables
          : () => {
              main.replaceChildren(source);
              body.scrollTop = scroll;
              find("footer .keep").focus({ preventScroll: true });
            };
    }
    const choices = durations
      .map(
        (n) =>
          `<label><input type="radio" name="minutes" value="${n}" ${n === minutes ? "checked" : ""}>${durationLabel(n)}</label>`,
      )
      .join("");
    page(
      true,
      "Auto-stop long queries",
      limitDescription(minutes),
      `<div class="presets" role="radiogroup" aria-labelledby="subject" aria-describedby="meaning">${choices}</div>`,
      () => void save({ autoStopMinutes: minutes, setupStep: 3 }, agent),
    );
    find(".back").onclick = () => previous();
    find(".presets").onchange = (e) => {
      minutes = Number((e.target as HTMLInputElement).value);
      find("#meaning").textContent = limitDescription(minutes);
    };
  }
  async function agent() {
    if (agentPage) {
      main.replaceChildren(agentPage);
      find('[aria-pressed="true"]').focus();
      return;
    }
    const back = () =>
      void save({ setupStep: 2 }, () => {
        agentPage = find(".setup");
        duration();
      });
    const done = () => void save({ setupStep: undefined }, close);
    main.inert = true;
    try {
      const { state } = await serviceStatus();
      main.inert = false;
      if (!main.isConnected) return;
      if (!canManageAgents(state)) return unavailable();
      if (await setup(main, profile, close, back, "Time limit", done)) return;
    } catch {
      main.inert = false;
      if (main.isConnected) unavailable();
      return;
    }
    if (main.isConnected) close();
  }
  if (start === 1) schema("first");
  else if (start === 2) duration();
  else void agent();
}
