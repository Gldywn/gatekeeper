import { escapeName } from "../../plugin/src/html";
import { chevronRight, historyIcon, keyIcon, schemaIcon, xIcon } from "../../plugin/src/icons";
import { switchInput } from "../../plugin/src/render/controls";
import { brand, type Color, palette, selector } from "./appearance";
import { disclosure, getModels, type Model, recipient } from "./models";
import { confirmChange, type Directory, type Profile } from "./profile";

export type Settings = {
  color?: Color;
  schemaAccess: boolean;
  recentlyResolved: number;
};

export function settingsHtml(profile: Profile) {
  const s = profile.settings;
  const section = (name: string) =>
    `<div class="set-group-head"><span class="set-group-name">${name}</span></div>`;
  const row = (name: string, description: string, control: string, style = "") =>
    `<div class="set-row ${style}"><div class="set-text"><span class="set-name">${name}</span><span class="set-desc">${description}</span></div><span class="set-control">${control}</span></div>`;
  return `<div class="detail-card settings-card" aria-labelledby="settingsTitle">
 <div class="panel-head">${brand}<span class="panel-title" id="settingsTitle">Settings<small>${escapeName(profile.name)}</small></span>${selector}<button class="detail-close" type="button" data-close aria-label="Close settings">${xIcon}</button></div>
 <section class="set-group">${section(keyIcon + "Permissions")}
 ${row("Execution mode", "Which statements can run once you approve.", "Read-only")}
 <button type="button" class="set-row model-link" data-permissions><span class="set-name">Tables and columns</span><span class="set-control">Edit permissions${chevronRight}</span></button>
 <button type="button" class="set-row model-link" data-model><span class="set-name">Decision model</span><span class="model-name" data-recipient></span><span class="set-control">Configure${chevronRight}</span></button>
 ${row("Auto mode", "Run eligible reads without your approval and return their results to your agents.", switchInput("automatic", "Auto mode", false))}
 ${row(`<span class="set-ico">${schemaIcon}</span>Schema access <span class="set-rec">recommended</span>`, 'Give connected agents your database structure (tables, columns, types, keys) so they write more accurate, valid SQL instead of guessing names. Never exposes any row data. <span class="set-note">Off by default.</span>', switchInput("schemaAccess", "Schema access", s.schemaAccess), "recommend")}
 </section>
 <section class="set-group">${section(historyIcon + "History")}
 ${row("Recently resolved", "How many of the latest decisions the Queue shows.", `<select class="set-select" data-setting="recentlyResolved" aria-label="Recently resolved count">${[10, 20, 50].map((n) => `<option value="${n}" ${n === s.recentlyResolved ? "selected" : ""}>${n}</option>`).join("")}</select>`)}
 </section>
 <div role="alert" hidden class="warning failure">Changes couldn’t be saved. Try again.</div></div>`;
}

function consent(model: Model) {
  const template = document.createElement("template");
  template.innerHTML = `<p>Eligible <code>SELECT</code> reads run automatically and return their results to your agents. <b>Write and Destructive always need your approval</b>.</p><p class="privacy">${disclosure(model)}</p>`;
  return template.content;
}

export function preferences(
  panel: HTMLElement,
  profile: Profile,
  changed: () => void,
  models: () => void,
  permissions: () => void,
) {
  const hint = panel.querySelector<HTMLElement>(".sa-hint-wrap")!;
  const gear = panel.querySelector<HTMLButtonElement>(".gear:not([data-control])")!;
  const schema = panel.querySelector<HTMLButtonElement>(".sa-hint")!;
  const sync = () => {
    hint.dataset.on = String(profile.settings.schemaAccess);
  };
  sync();
  function open(opener: HTMLElement) {
    const view = document.createElement("section");
    view.className = "detail preferences";
    view.innerHTML = settingsHtml(profile);
    const close = view.querySelector<HTMLButtonElement>("[data-close]")!;
    panel.append(view);
    panel.classList.add("show-preferences");
    const controls = view.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '[data-setting]:not([data-setting="automatic"])',
    );
    const automatic = view.querySelector<HTMLInputElement>('[data-setting="automatic"]')!;
    const change = view.querySelector<HTMLButtonElement>("[data-model]")!;
    const error = view.querySelector<HTMLElement>("[role=alert]")!;
    change.onclick = models;
    view.querySelector<HTMLButtonElement>("[data-permissions]")!.onclick = permissions;
    automatic.disabled = true;
    void getModels()
      .then((catalog) => {
        if (!view.isConnected) return;
        const selected = catalog.selected;
        const model = catalog.available.find((m) => m.id === selected?.model);
        let enabled = !!catalog.automatic?.includes(profile.profileId);
        automatic.checked = enabled;
        const available =
          !!model &&
          model.state === "available" &&
          selected?.inUse &&
          (!model.credential || selected?.hasKey);
        automatic.disabled = !enabled && !available;
        if (model && selected?.inUse)
          view.querySelector("[data-recipient]")!.innerHTML = recipient(model);
        automatic.onchange = async () => {
          const next = automatic.checked;
          automatic.checked = enabled;
          if (!selected || (next && !model)) return;
          error.hidden = true;
          view.inert = true;
          try {
            if (
              next &&
              model &&
              !(await confirmChange("Auto mode", consent(model), "Enable Auto mode"))
            )
              return;
            if (!view.isConnected) return;
            enabled =
              (await window.__TAURI__.core.invoke("shell", {
                action: "autoMode",
                profileId: profile.profileId,
                destinationRevision: profile.destinationRevision,
                revision: selected.revision,
                enabled: next,
              })) === true;
            automatic.checked = enabled;
            automatic.disabled = !enabled && !available;
          } catch {
            automatic.closest(".set-row")!.after(error);
            error.hidden = false;
          } finally {
            view.inert = false;
            automatic.focus({ preventScroll: true });
          }
        };
      })
      .catch(() => {
        view.querySelector("[data-recipient]")!.textContent = "Unavailable";
      });
    close.onclick = () => {
      view.remove();
      panel.classList.remove("show-preferences");
      opener.focus();
      changed();
    };
    (opener === schema ? controls[0] : close).focus();
    async function save(
      flag: keyof Settings,
      value: Settings[keyof Settings],
      control?: HTMLInputElement | HTMLSelectElement,
    ) {
      error.hidden = true;
      view.inert = true;
      try {
        const response = (await window.__TAURI__.core.invoke("shell", {
          action: "settings",
          editId: profile.editId,
          settings: { ...profile.settings, [flag]: value },
        })) as Directory;
        const saved = response.profiles.find((p) => p.profileId === profile.profileId);
        if (!saved) throw Error();
        Object.assign(profile, saved);
        sync();
        if (!control)
          panel.parentElement
            ?.querySelector<HTMLElement>(".select[aria-current]")
            ?.closest<HTMLElement>(".cell")
            ?.setAttribute("data-color", saved.settings.color ?? "Graphite");
        return true;
      } catch {
        if (control instanceof HTMLInputElement) control.checked = !!profile.settings[flag];
        else if (control) control.value = String(profile.settings[flag]);
        (control?.closest(".set-row") ?? view.querySelector(".panel-head"))?.after(error);
        error.hidden = false;
        return false;
      } finally {
        view.inert = false;
        (control ?? view.querySelector<HTMLElement>(".tone-selector"))?.focus({
          preventScroll: true,
        });
      }
    }
    palette(view, profile.settings.color, (color) => save("color", color));
    for (const control of controls) {
      control.onchange = () =>
        save(
          control.dataset.setting as keyof Settings,
          control instanceof HTMLInputElement ? control.checked : Number(control.value),
          control,
        );
    }
  }
  gear.onclick = () => open(gear);
  schema.onclick = () => open(schema);
}
