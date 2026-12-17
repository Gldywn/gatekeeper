import { escapeName } from "../../plugin/src/html";
import { gearIcon, schemaIcon, xIcon } from "../../plugin/src/icons";
import { switchInput } from "../../plugin/src/render/controls";
import { disclosure, getModels } from "./models";
import { confirmChange, type Directory, type Profile } from "./profile";

export type Settings = {
  suggestions?: boolean;
  schemaAccess: boolean;
  piiFlagging: boolean;
  clientFlagging: boolean;
  recentlyResolved: number;
};

export function settingsHtml(profile: Profile) {
  const s = profile.settings;
  const section = (name: string) =>
    `<div class="set-group-head"><span class="set-group-name">${name}</span></div>`;
  const row = (name: string, description: string, control: string, style = "") =>
    `<div class="set-row ${style}"><div class="set-text"><span class="set-name">${name}</span><span class="set-desc">${description}</span></div><span class="set-control">${control}</span></div>`;
  return `<div class="detail-card settings-card" aria-labelledby="settingsTitle">
 <div class="panel-head"><span class="panel-head-ico">${gearIcon}</span><span class="panel-title" id="settingsTitle">Settings · ${escapeName(profile.name)}</span><button class="detail-close" type="button" data-close aria-label="Close settings">${xIcon}</button></div>
 <section class="set-group">${section("Access")}
 ${row("Execution mode", "Which statements can run once you approve.", "Read-only")}
 ${row("Auto mode", 'Run eligible reads without your approval and return their results to your agents. <span data-recipient></span> <button class="plain" type="button" data-model>Change</button>', switchInput("automatic", "Auto mode", false))}
 ${row(`<span class="set-ico">${schemaIcon}</span>Schema access <span class="set-rec">recommended</span>`, 'Give connected agents your database structure (tables, columns, types, keys) so they write more accurate, valid SQL instead of guessing names. Never exposes any row data. <span class="set-note">Off by default.</span>', switchInput("schemaAccess", "Schema access", s.schemaAccess), "recommend")}
 </section>
 <section class="set-group">${section("Detection")}
 ${row("Check manual reads", "<span data-manual-recipient></span>", switchInput("suggestions", "Check manual reads", !!s.suggestions))}
 ${row('PII flagging <span class="set-ex pii">email</span>', "Highlight person-data columns the agent will receive.", switchInput("piiFlagging", "PII flagging", s.piiFlagging))}
 ${row('Client-data flagging <span class="set-ex client">company</span>', "Highlight company and commercial columns the agent will receive.", switchInput("clientFlagging", "Client-data flagging", s.clientFlagging))}
 </section>
 <section class="set-group">${section("History")}
 ${row("Recently resolved", "How many of the latest decisions the Queue shows.", `<select class="set-select" data-setting="recentlyResolved" aria-label="Recently resolved count">${[10, 20, 50].map((n) => `<option value="${n}" ${n === s.recentlyResolved ? "selected" : ""}>${n}</option>`).join("")}</select>`)}
 </section>
 <div role="alert" hidden class="warning failure">Changes couldn’t be saved. Try again.</div></div>`;
}

export function preferences(
  panel: HTMLElement,
  profile: Profile,
  changed: () => void,
  models: () => void,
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
    const manual = view.querySelector<HTMLInputElement>('[data-setting="suggestions"]')!;
    const recipient = view.querySelector<HTMLElement>("[data-manual-recipient]")!;
    const change = view.querySelector<HTMLButtonElement>("[data-model]")!;
    const error = view.querySelector<HTMLElement>("[role=alert]")!;
    change.onclick = models;
    let hasModel = false;
    automatic.disabled = true;
    manual.disabled = !manual.checked;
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
          !selected?.needsUpdate &&
          (!model.credential || selected?.hasKey);
        automatic.disabled = !enabled && !available;
        if (model) view.querySelector("[data-recipient]")!.textContent = disclosure(model, "sees");
        recipient.textContent = available && model ? disclosure(model) : "Unavailable";
        hasModel = !!available;
        manual.disabled = !hasModel && !manual.checked;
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
              !(await confirmChange(
                "Auto mode",
                `Eligible SELECT reads run automatically and return their results to your agents. Everything else waits for you, and Write and Destructive always need your approval. ${disclosure(model)}`,
                "Enable Auto mode",
              ))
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
        recipient.textContent = "Unavailable";
      });
    close.onclick = () => {
      view.remove();
      panel.classList.remove("show-preferences");
      opener.focus();
      changed();
    };
    (opener === schema ? controls[0] : close).focus();
    for (const control of controls) {
      control.onchange = async () => {
        const flag = control.dataset.setting as keyof Settings;
        const value = control instanceof HTMLInputElement ? control.checked : Number(control.value);
        error.hidden = true;
        close.disabled = true;
        for (const input of controls) input.disabled = true;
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
        } catch {
          if (control instanceof HTMLInputElement) control.checked = !!profile.settings[flag];
          else control.value = String(profile.settings[flag]);
          control.closest(".set-row")!.after(error);
          error.hidden = false;
        } finally {
          for (const input of controls) input.disabled = false;
          manual.disabled = !hasModel && !manual.checked;
          close.disabled = false;
          control.focus({ preventScroll: true });
        }
      };
    }
  }
  gear.onclick = () => open(gear);
  schema.onclick = () => open(schema);
}
