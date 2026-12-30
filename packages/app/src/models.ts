import type { SensitivityRecord } from "@gatekeeper/shared";
import jev from "../../../landing/src/assets/typesafe-mark.svg?raw";
import clouds from "../../service/src/cloud-models.json";
import type { Adapter, Concern, Scores } from "../../service/src/decision";
import { localModelName } from "../../shared/src/local-model";
import { escapeName } from "../../ui/src/html";
import {
  arrowUpRight,
  botIcon,
  checkIcon,
  chevronRight,
  downloadIcon,
  gearIcon,
  keyIcon,
  openaiIcon,
  pencilIcon,
  shieldCheckIcon,
} from "../../ui/src/icons";
import { alerts, allAlerts, dataMarks, reviewIcon } from "../../ui/src/render/findings";
import { reviewName } from "../../ui/src/render/queue";
import release from "../kev/release.json";
import {
  addBack,
  type Back,
  failure,
  foreword,
  heading,
  lateSpinner,
  refreshIcon,
  spinner,
} from "./appearance";
import { traceCheck } from "./motion";
import { confirmChange } from "./profile";
import { approved, evaluating } from "./swarm";

export type Model = Omit<Adapter, "connect" | "invalidKey" | "defaults"> & {
  defaults: Scores | null;
  received?: number;
  failed?: boolean;
  checking?: boolean;
  // The GB of memory this model needs, on a Mac that has less.
  memory?: number;
};
export type Catalog = {
  available: Model[];
  automatic?: string[];
  hasSelection?: boolean;
  policy: string;
  saved?: SavedModel[];
  selected?: SavedModel;
};
type SavedModel = {
  model: string;
  revision: string;
  inUse: boolean;
  hasKey: boolean;
  thresholds: Scores | null;
  needsUpdate: boolean;
};
export type Finding = {
  model: string;
  name: string;
  concerns: string[] | null;
  reason?: string | null;
};
export const checkingRead = `<span class="checking-read">${spinner}<span class="sr-only">Checking…</span></span>`;

function concernLines(concerns: string[]) {
  return Object.entries(allAlerts)
    .filter(([id]) => concerns.includes(id))
    .map(([, alert]) => {
      return `<span><span class="review-icons">${reviewIcon(alert)}</span>${alert.sentence}</span>`;
    })
    .join("\n");
}

export function concernText(
  finding?: Finding | null,
  judging?: Pick<Finding, "model" | "name"> & { automatic?: boolean },
  beat?: "judging" | "approved",
  evaluation?: string,
) {
  const automaticRun = beat === "approved";
  const model = finding ?? judging;
  if (!model) return automaticRun ? approved : "";
  const automatic = !finding && judging?.automatic;
  const source = `<span class="source"${automatic ? ' aria-hidden="true"' : ""}>${artwork(model.model).icon}${escapeName(model.name)}</span>`;
  if (automaticRun) return source + approved;
  if (automatic) return source + evaluating(model.name, beat === "judging", evaluation);
  if (!finding) return source + checkingRead;
  const { concerns, reason } = finding;
  if (!concerns?.length) {
    const status = concerns
      ? "No concerns flagged."
      : reason === "size"
        ? "Query too long to check."
        : "Check unavailable.";
    return `${source}<span>${status}</span>`;
  }
  const lines = concernLines(concerns);
  return lines ? `${source}<span class="finding concerns">${lines}</span>` : "";
}

export type Hold = {
  kind: "custom" | "function" | "view" | "foreign" | "relation";
  name: string | null;
};

export function recordedFindings(record?: SensitivityRecord) {
  if (!record || !("marks" in record)) return "";
  const marks = record.marks
    .map((key) => {
      const mark = dataMarks[key];
      return `<span class="marked-name">${reviewIcon(mark)}${mark.label}</span>`;
    })
    .join("");
  const permissions = marks
    ? `<div class="cs-auto fn"><span class="source">${keyIcon}Permissions</span><span class="finding settings-found">${marks}</span></div>`
    : "";
  const check = concernText(record.check);
  if (!permissions && !check) return "";
  return `<div class="review-lines">${permissions}${check ? `<div class="cs-auto">${check}</div>` : ""}</div>`;
}
const heldNouns = {
  custom: "custom function",
  function: "function",
  view: "view",
  foreign: "foreign table",
  relation: "table",
};
export function holdFinding({ kind, name }: Hold) {
  const source =
    kind === "custom" || kind === "function"
      ? `${functionIcon}Functions`
      : `${tableGrid}${kind === "view" ? "Views" : "Tables"}`;
  const what = heldNouns[kind];
  // The driver does not say what a "relation" is, only that it cannot vouch for reading it.
  const target = name
    ? `${kind === "relation" ? "" : `the ${what} `}<span class="punctuated">${reviewName(name)},</span>`
    : `a ${what} in this query,`;
  return `<div class="cs-auto fn"><span class="source">${source}</span><span class="finding">Can’t check ${target} so this read needs your review.</span></div>`;
}

export function tabs(
  active: "service" | "agents" | "models" | "permissions",
  running = true,
  downloading = false,
) {
  const button = (key: string, name: string, icon: string) => {
    const enabled = running || key === "service" || (key === "models" && downloading);
    return `<button type="button" class="${key}" ${key === active ? 'disabled aria-pressed="true"' : enabled ? "" : "disabled"}>${icon}${name}</button>`;
  };
  return `<div class="tabs">${button("service", "General", gearIcon)}${button("permissions", "Permissions", keyIcon)}${button("agents", "Agents", botIcon)}${button("models", "Decision model", cube)}</div>`;
}

const invoke = (args: object) => window.__TAURI__.core.invoke("shell", args);
export const getModels = () => invoke({ action: "models" }) as Promise<Catalog>;
const savedFor = (catalog: Catalog, model: Model) =>
  catalog.selected?.model === model.id
    ? catalog.selected
    : catalog.saved?.find((s) => s.model === model.id);

const mac =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3.5" width="20" height="14" rx="2"/><path d="M8 21h8m-4-3v3"/></svg>';
const gem =
  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C11.3 6.5 6.5 11.3 0 12c6.5.7 11.3 5.5 12 12 .7-6.5 5.5-11.3 12-12C17.5 11.3 12.7 6.5 12 0"/></svg>';

export const glyph = (d: string) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="' +
  d +
  '"/></svg>';
const cube = glyph("M12 2 21 7 21 17 12 22 3 17 3 7ZM3 7 12 12 21 7M12 12V22M7.5 4.5 16.5 9.5");
const cloud = glyph("M6 19a5 5 0 0 1-1-9.9A7 7 0 0 1 18.6 10 4.6 4.6 0 0 1 18 19Z");
const functionIcon = glyph(
  "M8 4H6Q4 4 4 6V10L2 12 4 14V18Q4 20 6 20H8M16 4H18Q20 4 20 6V10L22 12 20 14V18Q20 20 18 20H16M14 8l-4 8",
);
export const tableGrid = glyph("M3 4H21V20H3ZM3 9H21M9 9V20");
export const columnSource = `<span class="source">${tableGrid}Columns</span>`;
const cloudData =
  "Only the SQL structure with table and column names is sent. Rows and values are never sent.";
const localData = "All data stays on this Mac.";
const info = glyph("M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9h.01");
const privacy = (title: string, text: string) =>
  `<p class="privacy">${info}<span><b>${title}</b>${text}</span></p>`;
const mark = (icon: string, kind: string) =>
  `<span class="model-mark ${kind}" aria-hidden="true">${icon}</span>`;
const { policy: _policy, ...providers } = clouds;
const description = (id: string) => Object.values(providers).find((item) => item.id === id);
const marks: Record<string, string> = { typesafe: jev, gem };
function artwork(id: string) {
  const kind = description(id === clouds.jev.previous ? clouds.jev.id : id)?.mark ?? "";
  return { icon: marks[kind] ?? cube, kind };
}
function modelMark(model: Model) {
  const { icon, kind } = artwork(model.id);
  return mark(icon, kind);
}
function modelName(model: Model) {
  return escapeName(model.name);
}
export function recipient(model: Model) {
  return artwork(model.id).icon + modelName(model);
}
export function disclosure(model: Model) {
  return model.location === "cloud"
    ? privacy(`${modelName(model)} is a cloud model.`, cloudData)
    : privacy(`${modelName(model)} is a local model that runs on this Mac.`, localData);
}
const autoWarning = "Auto mode will turn off on all connections.";
export function library(catalog: Catalog) {
  const soon = (icon: string, kind: string, name: string) =>
    `<div class="lined soon">${mark(icon, kind)}<b>${name}</b><small>Coming soon</small></div>`;
  const entries = (location: Model["location"]) =>
    catalog.available
      .filter((model) => model.location === location)
      .sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended))
      .map((model) => {
        // Proof builds supply their own helper and report its download size.
        if (location === "local" && release === null && model.downloadBytes === null)
          return soon(cube, "", localModelName);
        const recommendation = model.recommended
          ? '<small class="recommended">Recommended</small>'
          : "";
        const label = `${modelMark(model)}<b>${modelName(model)}${recommendation}</b>`;
        if (model.state === "unavailable" && !model.failed && !model.checking)
          return `<div class="lined soon">${label}<small>${model.memory ? `Needs ${model.memory} GB of memory` : "Unavailable"}</small></div>`;
        const state = savedFor(catalog, model)?.inUse
          ? '<small class="current">In use</small>'
          : "";
        return `<button class="lined" data-open="${escapeName(model.id)}">${label}${state}${chevronRight}</button>`;
      })
      .join("");
  return `<section class="sheet flow library" aria-labelledby="heading">${heading("Settings")}
 <div class="flowbody">${tabs("models", !!catalog.policy)}
 ${foreword("The model you choose checks every read on <strong>all connections</strong> for sensitive data. When <strong>Auto mode</strong> is on, it also decides which reads can run without your approval.", shieldCheckIcon)}
 <section><h2>${cloud}Cloud</h2><p class="kind">Cloud models run on the provider’s servers. ${cloudData}</p><div class="bunch">${entries("cloud") || "Unavailable"}${soon(openaiIcon, "openai", "OpenAI Decisions")}</div></section>
 <section><h2>${mac}Local</h2><p class="kind">Local models run on this Mac. ${localData}</p><div class="bunch">${entries("local") || "Unavailable"}</div></section>
 </div></section>`;
}

const ids = Object.keys(alerts) as Concern[];
const percent = (value: number) => Number((value * 100).toFixed(10));
type Edit = "key" | "cutoffs" | undefined;

function fileSize(total: number, received?: number) {
  const gb = total >= 1_000_000_000;
  const amount = (bytes: number) =>
    gb ? (bytes / 1_000_000_000).toFixed(2) : String(Math.round(bytes / 1_000_000));
  const size = `${amount(total)} ${gb ? "GB" : "MB"}`;
  return received === undefined ? size : `${amount(received)} of ${size}`;
}
// A failed start. The files stay good, and the host allows another one after a while.
const stalled = (model: Model) => model.state === "available" && !!model.failed;
// The bar is full while the downloaded files are checked, so the text takes over.
function fileText(model: Model) {
  const { received, state, failed } = model;
  const total = model.downloadBytes!;
  const checking = model.checking || received === total;
  const status = checking ? `${spinner}Checking…` : state === "available" && !failed ? "Ready" : "";
  const size = fileSize(total, checking ? undefined : received);
  return status ? `${status}<span class="file-weight">${size}</span>` : size;
}
function fileControl(model: Model) {
  const progress = model.received;
  const button =
    model.state !== "download"
      ? '<button class="link destructive remove">Remove file</button>'
      : progress !== undefined
        ? '<button class="plain stop">Cancel download</button>'
        : `<button class="plain download">${downloadIcon}Download</button>`;
  return `<div class="resource"><div class="resource-name">${mac}<div><b>Model file</b><small>${fileText(model)}</small>${model.failed ? '<span role="alert" class="danger">Unavailable</span>' : ""}</div></div><div class="commands">${button}</div></div>
  ${progress === undefined ? "" : `<div class="track"><progress aria-label="Download" max="${model.downloadBytes}" value="${progress}"></progress></div>`}`;
}

export function fields(catalog: Catalog, model: Model, edit?: Edit) {
  const saved = savedFor(catalog, model);
  const scores = saved?.thresholds ?? model.defaults;
  const name = modelName(model);
  const local = model.location === "local";
  const start = `<section class="sheet flow model" aria-labelledby="heading">${heading(name, { back: "Decision model", mark: modelMark(model) })}
 <div class="flowbody"><div class="bunch setup-group">`;
  const buttons = `<button class="plain cancel">Cancel</button>`;
  const useRow = (action = "") => `<div class="use-row">${disclosure(model)}${action}</div>`;
  if (!local && (edit === "key" || !saved?.hasKey)) {
    const source = description(model.id);
    const link = source
      ? `<button class="link get-key">${escapeName(source.keyLabel)}${arrowUpRight}</button>`
      : "";
    return `${start}<div class="key">
 <div class="titles"><label for="model-key"><b>${saved?.hasKey ? "New API key" : "API key"}</b></label>${link}</div>
 <div class="field"><input id="model-key" class="confirm-input" type="password" maxlength="4096" autocomplete="off" placeholder="Paste your API key" aria-describedby="key-error key-storage"></div>
 <p role="alert" id="key-error"></p>${failure}
 <div class="actions"><span class="set-note" id="key-storage">API keys are saved in macOS Keychain.</span>${saved?.hasKey ? buttons : ""}<span role="status"></span><button class="btn approve write test" hidden>Test and save key</button></div></div>
 ${useRow()}</div></div></section>`;
  }
  const missing = model.state !== "available" || model.failed || model.checking || !model.defaults;
  const editing = edit === "cutoffs";
  const use = saved?.inUse
    ? `<div class="commands"><span class="using">${checkIcon}In use</span><button class="plain off" ${editing ? "disabled" : ""}>Turn off</button></div>`
    : `<button class="btn approve write use" ${missing || editing ? "disabled" : ""}>Use ${name}</button>`;
  const status = '<span role="status"></span>';
  const resource = local
    ? fileControl(model)
    : `<div class="resource"><div class="resource-name">${keyIcon}<div><b>API key</b><small>Saved in Keychain</small>${status}</div></div>
 <div class="commands"><button class="plain test">Test connection</button><button class="link replace">Replace</button><button class="link destructive delete">Delete</button></div></div>`;
  const rows =
    scores &&
    ids
      .map((id) => {
        const value = percent(scores[id]);
        const control = editing
          ? `<span class="percent"><input aria-label="${alerts[id].label} percent" inputmode="decimal" data-score="${id}" value="${value}">%</span>`
          : `<span class="value">${value}%</span>`;
        return `<label class="lined">${alerts[id].icon}<span>${alerts[id].label}</span><i class="meter" aria-hidden="true"></i>${control}</label>`;
      })
      .join("");
  const change = editing
    ? `<button class="plain reset">${refreshIcon}Reset to defaults</button>`
    : missing
      ? ""
      : `<button class="plain edit">${pencilIcon}Edit</button>`;
  return `${start}${resource}
 ${useRow(use)}</div>
 ${
   rows
     ? `<section class="cutoffs"><div class="titles"><b>Cutoffs</b>${change}</div>
 <p>Lower cutoffs flag more reads for review.</p><div class="bunch">${rows}
 ${editing ? `<div class="actions">${buttons}<button class="btn approve write save">Save cutoffs</button></div>` : ""}</div></section>`
     : ""
}
 ${failure}</div></section>`;
}

async function testConnection(args: object, current: () => boolean) {
  const { token } = (await invoke({ action: "testModel", ...args })) as { token: string };
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!current()) return;
    const { connected, reason } = (await invoke({ action: "modelStatus", token })) as {
      connected: boolean | null;
      reason?: string;
    };
    if (connected === true) return true;
    if (connected !== null)
      return connected === false && (reason === "refused" || reason === "unreachable")
        ? reason
        : "unknown";
  }
  return "unknown";
}
export async function models(
  main: HTMLElement,
  service: () => void,
  agents: () => void,
  close: () => void,
  permissions: () => void,
  returnTo?: Back,
) {
  const find = <T extends HTMLElement = HTMLButtonElement>(s: string) => main.querySelector<T>(s)!;
  main.innerHTML = `<section class="sheet flow library">${heading("Settings")}</section>`;
  if (returnTo) addBack(main, returnTo);
  find(".close").onclick = close;
  const initial = main.firstElementChild;
  let catalog: Catalog = await getModels().catch(() => ({ available: [], policy: "" }));
  if (main.firstElementChild !== initial) return;
  let model: Model;
  // "Use" on a local model waits until it has proved that it starts. This is what the person
  // chose, and against which selection.
  let chosen: string | undefined;
  const choice = () =>
    JSON.stringify([model.id, savedFor(catalog, model)?.revision, catalog.selected?.revision]);
  let top = 0;
  function overview() {
    chosen = undefined;
    main.innerHTML = library(catalog);
    if (returnTo) addBack(main, returnTo);
    const body = find<HTMLElement>(".flowbody");
    body.scrollTop = top;
    find(".service").onclick = service;
    find(".agents").onclick = agents;
    find(".permissions").onclick = permissions;
    find(".close").onclick = close;
    const buttons = Array.from(main.querySelectorAll<HTMLButtonElement>("[data-open]"));
    for (const button of buttons)
      button.onclick = () => {
        top = body.scrollTop;
        model = catalog.available.find((m) => m.id === button.dataset.open)!;
        detail();
      };
    (buttons.find((b) => b.dataset.open === model?.id) ?? buttons[0] ?? find(".close")).focus({
      preventScroll: !!model,
    });
  }
  function detail(edit?: Edit, connected = false): Promise<void> | undefined {
    // A new edit replaces the pending choice, even while the catalog is being read again.
    if (edit) chosen = undefined;
    main.innerHTML = fields(catalog, model, edit);
    find(".close").onclick = close;
    find(".back").onclick = overview;
    const saved = savedFor(catalog, model);
    const inUse = saved?.inUse ?? false;
    const warning = inUse ? ` ${autoWarning}` : "";
    const args = { model: model.id, revision: saved?.revision };
    const error = find(".failure");
    const secret = find<HTMLInputElement>('input[type="password"]');
    async function save(
      key?: string,
      activate = inUse,
      thresholds: Scores | null = saved?.thresholds ?? null,
    ) {
      main.inert = true;
      try {
        const next = (await invoke({
          action: "saveModel",
          ...args,
          policy: catalog.policy,
          key,
          activate,
          thresholds,
        })) as Catalog;
        // A menu command can have replaced the page by now.
        main.inert = false;
        if (!error.isConnected) return;
        catalog = next;
        detail(undefined, !!key);
        if (activate && !inUse) traceCheck(find(".using"));
      } catch {
        main.inert = false;
        if (!error.isConnected) return;
        if (secret) {
          const retry = find(".test");
          retry.textContent = "Save key";
          retry.dataset.gesture = JSON.stringify({ action: "saveModel" });
          retry.hidden = false;
          find("[role=status]").replaceChildren();
          retry.focus();
        } else (edit === "cutoffs" ? find(".cutoffs") : find(".setup-group")).after(error);
        error.hidden = false;
      }
    }
    if (find(".cancel")) find(".cancel").onclick = () => detail();
    if (secret) {
      const source = description(model.id);
      if (source) {
        const link = find(".get-key");
        const request = { action: "openModelKeys", model: model.id };
        link.dataset.gesture = JSON.stringify(request);
        link.onclick = async (event) => {
          if (event.detail > 1) return;
          try {
            await invoke(request);
          } catch {
            // Leave a selectable destination if the system has no browser.
            if (link.isConnected) link.textContent = source.keyPage;
          }
        };
      }
      const test = find(".test");
      const status = find("[role=status]");
      const problem = find("#key-error");
      let attempt = 0;
      secret.oninput = () => {
        ++attempt;
        error.hidden = true;
        status.replaceChildren();
        problem.replaceChildren();
        secret.removeAttribute("aria-invalid");
        test.textContent = "Test and save key";
        delete test.dataset.gesture;
        test.onclick = check;
        test.hidden = !secret.value.trim();
      };
      secret.onkeydown = (event) => {
        if (event.key === "Enter" && !event.repeat && !event.isComposing && !test.hidden) {
          event.preventDefault();
          test.click();
        }
      };
      const check = async () => {
        const draft = secret.value;
        const key = draft.trim();
        if (!key || test.hidden || main.inert) return;
        const token = ++attempt;
        const current = () => secret.isConnected && attempt === token && secret.value === draft;
        error.hidden = true;
        problem.replaceChildren();
        test.hidden = true;
        secret.focus();
        status.innerHTML = `${spinner}Checking…`;
        const result = /^[!-~]{1,4096}$/.test(key)
          ? await testConnection({ ...args, key }, current).catch(() => "unknown")
          : "refused";
        if (!current()) return;
        if (result === true) {
          // A failed Keychain write may retry only the exact draft that passed.
          test.onclick = () => (current() ? save(key) : check());
          if (!document.hasFocus()) {
            window.addEventListener(
              "focus",
              () => {
                if (current()) void save(key);
              },
              { once: true },
            );
            return;
          }
          return save(key);
        }
        status.replaceChildren();
        if (result === "refused") {
          secret.value = "";
          secret.setAttribute("aria-invalid", "true");
          secret.focus();
          problem.textContent = "Please enter a valid API key.";
        } else {
          test.hidden = false;
          problem.textContent =
            result === "unreachable"
              ? "Can’t connect. Check your internet connection and try again."
              : "Connection failed. Try again.";
        }
      };
      secret.focus();
      return;
    }
    let use = () => save(undefined, true);
    let finish = (): Promise<void> | undefined => undefined;
    if (inUse) {
      const off = find(".off");
      off.onclick = async () => {
        // Only a fresh catalog lists the connections still using Auto mode.
        off.disabled = true;
        const current = await getModels().catch(() => undefined);
        if (!off.isConnected) return;
        off.disabled = false;
        off.focus();
        if (!current?.policy || current.selected?.revision !== args.revision) {
          find(".setup-group").after(error);
          error.hidden = false;
          return;
        }
        if (
          !current.automatic?.length ||
          (await confirmChange(`Turn off ${model.name}?`, autoWarning, "Turn off"))
        )
          await save(undefined, false);
      };
    } else {
      find(".use").onclick = async () => {
        if (
          catalog.hasSelection &&
          catalog.selected?.model !== model.id &&
          !(await confirmChange(
            `Use ${model.name}?`,
            "This changes the model and turns off Auto mode on all connections.",
            `Use ${modelName(model)}`,
          ))
        )
          return;
        await use();
      };
    }
    if (model.location === "local") {
      const resource = find(".resource");
      const row = find(".resource small");
      let said = fileText(model);
      let acting = false;
      const say = (text: string) => {
        // Writing the same text again would restart its mark.
        if (acting || text === said) return;
        row.innerHTML = said = text;
      };
      const refresh = async (action: string) => {
        if (action !== "models") {
          main.inert = true;
          // The process has to leave and the files to go. Nothing else on the page shows it.
          if (action === "removeModel" || action === "cancelDownload")
            row.insertAdjacentHTML("beforeend", lateSpinner);
          acting = true;
        }
        try {
          const next = (await (action === "models"
            ? getModels()
            : invoke({ action, ...args }))) as Catalog;
          if (!resource.isConnected) return;
          const item = next.available.find((m) => m.id === model.id);
          if (!next.available.length && action !== "models") {
            catalog = next;
            return overview();
          }
          if (!next.available.length) {
            // A transfer can finish while the child is restarting. Keep the
            // detail open until the catalog can report the outcome.
            say("Unavailable");
            if (model.received !== undefined) {
              find(".track").hidden = true;
              find(".stop").disabled = true;
            }
            poll(1500);
            return;
          }
          if (!item) throw Error();
          // Nothing redraws under an open question, or while a failed start stays failed.
          if (
            action === "models" &&
            (document.querySelector("dialog[open]:not(.sheet-host)") ||
              (stalled(model) && stalled(item)))
          )
            return void poll(1500);
          catalog = next;
          model = item;
          if (action === "models" && model.checking && find(".remove")) {
            poll();
          } else if (action === "models" && model.received !== undefined) {
            find(".track").hidden = false;
            find(".stop").disabled = false;
            find<HTMLProgressElement>("progress").value = model.received;
            say(fileText(model));
            poll();
          } else await detail();
        } catch {
          if (!resource.isConnected) return;
          if (action === "models") {
            poll(1500);
            return;
          }
          chosen = undefined;
          acting = false;
          row.querySelector(".late")?.remove();
          resource.after(error);
          error.hidden = false;
        } finally {
          if (action !== "models") main.inert = false;
        }
      };
      const poll = (delay = 250) =>
        setTimeout(() => {
          if (resource.isConnected) void refresh("models");
        }, delay);
      use = () => {
        chosen = choice();
        return refresh("checkModel");
      };
      finish = () => {
        if (!chosen || model.checking) return;
        const current = model.state === "available" && !model.failed && choice() === chosen;
        if (current && !document.hasFocus()) {
          // The host refuses a choice from a window in the background.
          const back = () => {
            if (chosen && resource.isConnected) void refresh("models");
          };
          window.addEventListener("focus", back, { once: true });
          return;
        }
        chosen = undefined;
        if (current) return save(undefined, true);
      };
      if (model.checking) {
        find(".remove").disabled = true;
        poll();
      } else if (model.received !== undefined) {
        find(".stop").onclick = () => refresh("cancelDownload");
        poll();
      } else if (model.state === "download")
        find(".download").onclick = () => refresh("downloadModel");
      else {
        find(".remove").onclick = async () => {
          if (
            await confirmChange(
              `Remove ${model.name}?`,
              `This removes the model file from this Mac.${warning}`,
              "Remove file",
            )
          )
            await refresh("removeModel");
        };
        if (stalled(model)) poll(1500);
      }
    } else {
      const test = find(".test");
      const status = find("[role=status]");
      const result = (ok: boolean) => {
        status.className = ok ? "passed" : "danger";
        status.innerHTML = ok
          ? `${checkIcon}Connected`
          : `${allAlerts.action_danger.icon}Connection failed`;
        if (ok) traceCheck(status);
      };
      if (connected) result(true);
      find(".replace").onclick = () => detail("key");
      find(".delete").onclick = async () => {
        if (
          await confirmChange(
            "Delete the saved API key?",
            `This removes the key for ${model.name} from Keychain.${warning}`,
            "Delete key",
          )
        )
          await save("", false);
      };
      test.onclick = async () => {
        test.disabled = true;
        status.replaceChildren();
        // A saved key has no status line until the answer. Beside its name, the mark moves nothing.
        status.className = "";
        const line = find(".resource b");
        line.insertAdjacentHTML("beforeend", lateSpinner);
        const ok = await testConnection(args, () => test.isConnected).catch(() => false);
        if (!test.isConnected) return;
        line.querySelector(".late")?.remove();
        test.disabled = false;
        result(ok === true);
      };
    }
    if (!model.defaults) {
      find(".back").focus();
      return;
    }
    const defaults = model.defaults;
    const inputs = Array.from(main.querySelectorAll<HTMLInputElement>("[data-score]"));
    const meters = main.querySelectorAll<HTMLElement>(".meter");
    const values = saved?.thresholds ?? defaults;
    const scores = { ...values };
    function update() {
      ids.forEach((id, i) => {
        const input = inputs[i];
        if (input) {
          const n = Number(input.value.replace(",", "."));
          const valid = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(input.value) && n <= 100;
          input.setAttribute("aria-invalid", String(!valid));
          // Reuse the exact cutoff when percent conversion would only change a rounding bit.
          scores[id] = !valid
            ? Number.NaN
            : n === percent(defaults[id])
              ? defaults[id]
              : n === percent(values[id])
                ? values[id]
                : n / 100;
        }
        meters[i].style.setProperty(
          "--pct",
          Number.isFinite(scores[id]) ? `${percent(scores[id])}%` : "0%",
        );
      });
      if (inputs.length)
        find(".save").disabled =
          ids.some((id) => !Number.isFinite(scores[id])) ||
          ids.every((id) => scores[id] === values[id]);
    }
    if (inputs.length) {
      for (const input of inputs) input.oninput = update;
      for (const button of main.querySelectorAll<HTMLButtonElement>(".resource button"))
        button.disabled = true;
      find(".reset").onclick = () => {
        inputs.forEach((input, i) => {
          input.value = String(percent(defaults[ids[i]]));
        });
        update();
      };
      find(".save").onclick = async () => {
        if (
          await confirmChange(
            "Save cutoffs?",
            inUse ? "Changing a cutoff turns off Auto mode on all connections." : "",
            "Save cutoffs",
          )
        )
          await save(
            undefined,
            inUse,
            ids.every((id) => scores[id] === defaults[id]) ? null : scores,
          );
      };
    } else if (find(".edit")) find(".edit").onclick = () => detail("cutoffs");
    update();
    const target = connected ? find(inUse ? ".replace" : ".use") : (inputs[0] ?? find(".back"));
    if (connected)
      target.onkeydown = (event) => {
        // Holding Return through the save must not also choose the model.
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      };
    target.focus();
    return finish();
  }
  overview();
}
