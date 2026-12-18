import { escapeName } from "../../plugin/src/html";
import { botIcon, shieldCheckIcon } from "../../plugin/src/icons";
import type { Adapter, Concern, Scores } from "../../server/app-only/decision";
import { heading } from "./appearance";

export type Model = Omit<Adapter, "connect">;
export type Catalog = {
  available: Model[];
  automatic?: string[];
  policy: string;
  selected?: {
    model: string;
    revision: string;
    hasKey: boolean;
    thresholds: Scores | null;
    needsUpdate: boolean;
  };
};
export type Finding = { model: string; name: string; concerns: Concern[] | null };
const labels: Record<Concern, string> = {
  personal_disclosure: "Personal data",
  organization_disclosure: "Client data",
  action_danger: "Action risk",
  secret_disclosure: "Access secrets",
  insufficient_context: "Unclear meaning",
};

export function concernText(finding?: Finding | null) {
  if (!finding || finding.concerns?.length === 0) return "";
  const text = finding.concerns
    ? finding.concerns.map((id) => labels[id]).join(", ")
    : "Evaluation unavailable.";
  return `<b>${escapeName(finding.name)}</b> ${text}`;
}

export function tabs(active: "service" | "agents" | "models", running = true) {
  const button = (key: string, name: string, icon: string) =>
    `<button type="button" class="${key}" ${key === active ? 'disabled aria-pressed="true"' : !running ? "disabled" : ""}>${icon}${name}</button>`;
  return `<div class="tabs">${button("service", "Service", shieldCheckIcon)}${button("agents", "Agents", botIcon)}${button("models", "Decision model", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="M12 2 21 7 21 17 12 22 3 17 3 7ZM3 7 12 12 21 7M12 12V22M7.5 4.5 16.5 9.5"/></svg>')}</div>`;
}

const invoke = (args: object) => window.__TAURI__.core.invoke("shell", args);
export const getModels = () => invoke({ action: "models" }) as Promise<Catalog>;
export const selectedModel = (catalog: Catalog) =>
  catalog.available.find((m) => m.id === catalog.selected?.model) ?? catalog.available[0];

export function disclosure(model: Model, verb: "sees" | "receives" = "receives") {
  return model.disclosure === "sql"
    ? `${model.provider} ${verb} the SQL structure and the schema names it reads, never result rows.`
    : "On this Mac";
}

export function fields(catalog: Catalog, model: Model) {
  const saved = catalog.selected?.model === model.id ? catalog.selected : undefined;
  const provider = escapeName(model.provider);
  const values = saved?.thresholds ?? model.defaults;
  const needKey = model.credential === "apiKey";
  const available = model.state === "available";
  return `<div class="bunch">
  <div class="lined"><div><b>${provider}</b><small role="status">${!available ? "Unavailable" : needKey && !saved?.hasKey ? "API key required" : ""}</small></div>
  <select class="set-select" aria-label="Model">${catalog.available.map((m, i) => `<option value="${i}" ${m.id === model.id ? "selected" : ""}>${escapeName(m.name)} · ${escapeName(m.id)}</option>`).join("")}</select></div>
  ${needKey ? `<div class="lined">${saved?.hasKey ? '<b>API key saved</b><button type="button" class="plain replace">Replace</button><button type="button" class="plain danger delete">Delete</button>' : ""}<input aria-label="API key" class="confirm-input" type="password" placeholder="API key" autocomplete="off" ${saved?.hasKey ? "hidden" : ""}></div>` : ""}
  </div>
  <p>The model checks reads on every connection, even with Auto mode off. ${escapeName(disclosure(model))}</p>
  ${model.downloadBytes === null ? "" : `<small>${Math.ceil(model.downloadBytes / 1_000_000)} MB</small>`}
  <details><summary>Advanced</summary>
  <p>Higher cutoffs let more reads run automatically. Changing a cutoff turns off Auto mode on all connections.</p>
  <div class="bunch">${(Object.keys(labels) as Concern[]).map((id) => `<label class="lined">${labels[id]}<input class="confirm-input" type="number" data-score="${id}" required min="0" max="1" step="any" value="${values[id]}"></label>`).join("")}</div>
  <button type="button" class="plain reset">Reset to defaults</button></details>`;
}

export async function models(
  main: HTMLElement,
  service: () => void,
  agents: () => void,
  close: () => void,
) {
  main.innerHTML = `<section class="sheet flow servicebox" aria-labelledby="heading">${heading("Settings")}
  <div class="flowbody">${tabs("models")}<div class="model-fields"></div><div role="alert" hidden><p class="warning failure">Changes couldn’t be saved. Try again.</p></div></div>
  <footer><button type="button" class="plain test" disabled>Test connection</button><button type="button" class="plain cancel">Cancel</button><button type="button" class="btn approve write" disabled>Save</button></footer></section>`;
  const panel = main.querySelector<HTMLElement>(".model-fields")!;
  const button = (s: string) => main.querySelector<HTMLButtonElement>(s)!;
  button(".service").onclick = service;
  button(".agents").onclick = agents;
  button(".close").onclick = button(".cancel").onclick = close;
  const error = main.querySelector<HTMLElement>('[role="alert"]')!;
  const test = button(".test"),
    save = button(".approve");
  const catalog = await getModels().catch(() => null);
  if (!panel.isConnected) return;
  if (!catalog?.available.length) {
    panel.textContent = "Unavailable";
    return;
  }
  function show(model: Model) {
    if (!catalog) return;
    panel.innerHTML = fields(catalog, model);
    error.hidden = true;
    const select = panel.querySelector("select")!;
    select.onchange = () => show(catalog.available[select.selectedIndex]);
    const status = panel.querySelector<HTMLElement>('[role="status"]')!;
    const secret = panel.querySelector<HTMLInputElement>('input[type="password"]');
    const scores = Array.from(panel.querySelectorAll<HTMLInputElement>("[data-score]"));
    const current = catalog.selected?.model === model.id;
    let deleted = false;
    const key = () => (deleted ? "" : secret && !secret.hidden ? secret.value : undefined);
    const payload = () => ({ model: model.id, revision: catalog.selected?.revision, key: key() });
    const thresholds = () =>
      Object.fromEntries(scores.map((s) => [s.dataset.score!, s.valueAsNumber])) as Scores;
    function refresh() {
      const available = model.state === "available";
      const changed = scores.some((s) => s.value !== s.defaultValue);
      test.disabled =
        !available || (!!model.credential && !(key() ?? (current && catalog?.selected?.hasKey)));
      save.disabled =
        !available ||
        scores.some((s) => !s.validity.valid) ||
        (current && !catalog?.selected?.needsUpdate && !changed && key() === undefined) ||
        (!deleted && secret !== null && !secret.hidden && !secret.value);
    }
    for (const score of scores) score.oninput = refresh;
    button(".reset").onclick = () => {
      for (const score of scores)
        score.value = String(model.defaults[score.dataset.score as Concern]);
      refresh();
    };
    if (secret) {
      secret.oninput = () => {
        status.textContent = "";
        refresh();
      };
      if (secret.hidden) {
        const replace = button(".replace"),
          remove = button(".delete");
        replace.onclick = remove.onclick = (e) => {
          deleted = e.currentTarget === remove;
          replace.parentElement!.replaceChildren(secret);
          secret.hidden = deleted;
          if (deleted) status.textContent = "API key required";
          else secret.focus();
          refresh();
        };
      }
    }
    refresh();
    test.onclick = async () => {
      const initial = key();
      test.disabled = true;
      status.textContent = "";
      const active = () => status.isConnected && key() === initial;
      try {
        const { token } = (await invoke({ action: "testModel", ...payload() })) as {
          token: string;
        };
        for (let i = 0; i < 50 && active(); i++) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          if (!active()) return;
          const { connected } = (await invoke({ action: "modelStatus", token })) as {
            connected: boolean | null;
          };
          if (connected === null) continue;
          if (active()) status.textContent = connected ? "Connected" : "Unavailable";
          return;
        }
        throw Error();
      } catch {
        if (active()) status.textContent = "Unavailable";
      } finally {
        if (status.isConnected) refresh();
      }
    };
    save.onclick = async () => {
      if (save.disabled) return;
      const custom = scores.some(
        (s) => s.valueAsNumber !== model.defaults[s.dataset.score as Concern],
      );
      main.inert = true;
      try {
        await invoke({
          action: "saveModel",
          ...payload(),
          policy: catalog.policy,
          thresholds: custom ? thresholds() : null,
        });
        close();
      } catch {
        error.hidden = false;
      } finally {
        main.inert = false;
      }
    };
  }
  show(selectedModel(catalog));
  button(".close").focus();
}
