import { chevronRight, historyIcon, keyIcon, schemaIcon, xIcon } from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { failure, heading, setText } from "./appearance";
import { getModels, recipient } from "./models";
import { connectionControls, explain, helpAuto, modeDescription } from "./modes";
import { canSignal } from "./motion";
import type { Directory, Profile } from "./profile";
import { connectionContext } from "./rail";
import type { Snapshot } from "./review";
import { showSheet } from "./sheet";

export type Settings = {
  schemaAccess: boolean;
  recentlyResolved: number;
  autoStopMinutes?: number;
  setupStep?: 1 | 2 | 3;
};

// Each save rotates the edit id, so every view keeps the saved copy in the shared profile.
export async function saveSettings(profile: Profile, change: Partial<Settings>) {
  const response = (await window.__TAURI__.core.invoke("shell", {
    action: "settings",
    editId: profile.editId,
    settings: { ...profile.settings, ...change },
  })) as Directory;
  const saved = response.profiles.find((p) => p.profileId === profile.profileId);
  if (!saved) throw Error("missing profile");
  Object.assign(profile, saved);
  return saved;
}

export function dismissSchema({ profileId, destinationRevision }: Profile) {
  return window.__TAURI__.core.invoke("shell", {
    action: "dismissSchema",
    profileId,
    destinationRevision,
  });
}

export const durations = [0, 1, 5, 15, 30];
export const durationLabel = (n: number) => (n ? `${n} min` : "Never");
export const limitDescription = (minutes = 0, settings = false) =>
  minutes
    ? "Gatekeeper asks the database to stop queries that reach this limit." +
      (settings ? " You can approve a single query without auto-stop." : "")
    : "Gatekeeper sets no time limit. The database may still stop a query.";

export function settingsHtml(profile: Profile) {
  const s = profile.settings;
  const section = (name: string) =>
    `<div class="set-group-head"><span class="set-group-name">${name}</span></div>`;
  const row = (name: string, description: string, control: string, style = "") =>
    `<div class="set-row ${style}"><div class="set-text"><span class="set-name">${name}</span><span class="set-desc">${description}</span></div><span class="set-control">${control}</span></div>`;
  return `<div class="settings-card" aria-labelledby="settingsTitle">
 ${heading("Settings", { context: connectionContext(profile), id: "settingsTitle", close: "Close settings" })}
 <div class="settings-body"><section class="set-group">${section(`${keyIcon}Permissions`)}
 ${row("Execution mode", modeDescription, '<span class="quick inline"></span>', "execution")}
 ${row("Auto-stop long queries", limitDescription(s.autoStopMinutes, true), `<select class="set-select" data-setting="autoStopMinutes" aria-label="Auto-stop long queries after">${durations.map((n) => `<option value="${n}"${n === (s.autoStopMinutes ?? 0) ? " selected" : ""}>${durationLabel(n)}</option>`).join("")}</select>`)}
 <button type="button" class="set-row model-link" data-permissions><span class="set-name">Tables and columns</span><span class="set-control">Edit permissions${chevronRight}</span></button>
 <button type="button" class="set-row model-link" data-model><span class="set-name">Decision model</span><span class="model-name" data-recipient></span><span class="set-control">Configure${chevronRight}</span></button>
 ${row(`Auto mode${helpAuto}`, "Run eligible reads without your approval and return their results to your agents.", switchInput("automatic", "Auto mode", false))}
 ${row(`<span class="set-ico">${schemaIcon}</span>Schema access <span class="set-rec">recommended</span>`, 'Give connected agents your database structure (tables, columns, types, keys) so they write more accurate, valid SQL instead of guessing names. Never exposes any row data. <span class="set-note">Off by default.</span>', switchInput("schemaAccess", "Schema access", s.schemaAccess), "recommend")}
 </section>
 <section class="set-group">${section(`${historyIcon}History`)}
 ${row("Recently resolved", "How many of the latest decisions the Queue shows.", `<select class="set-select" data-setting="recentlyResolved" aria-label="Recently resolved count">${[10, 20, 50].map((n) => `<option value="${n}" ${n === s.recentlyResolved ? "selected" : ""}>${n}</option>`).join("")}</select>`)}
 </section>
 ${failure}</div></div>`;
}

export function preferences(
  panel: HTMLElement,
  profile: Profile,
  changed: () => void,
  configure: (tab: "models" | "tables", back: () => void) => void,
  edit: (retest?: boolean) => void,
  refresh: () => void,
) {
  const gear = panel.querySelector<HTMLButtonElement>(".gear:not([data-control])")!;
  const bar = panel.querySelector<HTMLButtonElement>("#instant")!;
  const controls = connectionControls(panel, profile, edit, refresh);
  explain(panel.querySelector(".help-auto")!);
  let state: Snapshot | undefined;
  let catalog: Awaited<ReturnType<typeof getModels>> | undefined;
  let saving = false;
  let closed = false;
  const { profileId, destinationRevision } = profile;
  function update(snapshot: Snapshot) {
    if (!bar.isConnected) return;
    const synced = !!state;
    state = snapshot;
    controls(snapshot);
    const enabled = !!snapshot.automatic?.includes(profileId);
    const selected = catalog?.selected;
    const model = catalog?.available.find((m) => m.id === selected?.model);
    const available =
      model?.state === "available" && selected?.inUse && (!model.credential || selected.hasKey);
    const body = {
      action: "autoMode",
      profileId,
      destinationRevision,
      revision: selected?.revision,
      enabled: !enabled,
    };
    if (bar.getAttribute("aria-checked") !== String(enabled))
      bar.closest(".bar")?.toggleAttribute("data-sky", synced && canSignal(bar));
    bar.setAttribute("aria-checked", String(enabled));
    setText(bar.querySelector(".auto-value"), enabled ? "On" : "Off");
    const recipientName = panel.querySelector("[data-recipient]");
    if (recipientName && model && selected?.inUse) recipientName.innerHTML = recipient(model);
    else setText(recipientName, catalog ? "" : "Unavailable");
    for (const toggle of panel.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      '#instant,[data-setting="automatic"]',
    )) {
      if (toggle instanceof HTMLInputElement) toggle.checked = enabled;
      toggle.disabled = saving || !selected || (!enabled && !available);
      toggle.dataset.gesture = JSON.stringify(body);
      toggle.onclick = async (e) => {
        e.preventDefault();
        if (saving || e.detail > 1) return;
        saving = true;
        toggle.disabled = true;
        try {
          await window.__TAURI__.core.invoke("shell", body);
        } catch {
          const error = panel.querySelector<HTMLElement>(".preferences [role=alert]");
          if (error && toggle.closest(".set-row")) {
            toggle.closest(".set-row")!.after(error);
            error.hidden = false;
          } else console.warn("Connection or approval authority changed");
        } finally {
          saving = false;
          refresh();
        }
      };
    }
    const tip = panel.querySelector(".schema-tip");
    if (
      closed ||
      profile.settings.schemaAccess ||
      !snapshot.modes?.find((m) => m.profileId === profileId)?.offer
    ) {
      tip?.remove();
      return;
    }
    if (tip) return;
    const slot = document.createElement("section");
    slot.className = "schema-tip inline";
    slot.innerHTML =
      schemaIcon +
      '<span><b>Schema access is off.</b> Some features are limited.</span><button class="enable">Enable</button><button class="dismiss" aria-label="Close">' +
      xIcon +
      "</button>";
    panel.querySelector(".agents-strip")!.after(slot);
    slot.onclick = async (event) => {
      const button = (event.target as Element).closest("button");
      if (!button || slot.inert) return;
      slot.inert = true;
      try {
        if (button.classList.contains("enable"))
          await saveSettings(profile, { schemaAccess: true });
        else await dismissSchema(profile);
        closed = true;
        slot.remove();
        gear.focus();
        refresh();
      } catch {
        slot.inert = false;
        console.warn("Connection or approval authority changed");
      }
    };
  }
  async function loadCatalog() {
    catalog = await getModels().catch(() => undefined);
    if (state) update(state);
  }
  void loadCatalog();
  function open(opener: HTMLElement) {
    const view = document.createElement("dialog");
    view.className = "sheet-host preferences";
    view.setAttribute("aria-labelledby", "settingsTitle");
    view.innerHTML = settingsHtml(profile);
    const close = view.querySelector<HTMLButtonElement>("[data-close]")!;
    panel.append(view);
    showSheet(view);
    const controls = view.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '[data-setting]:not([data-setting="automatic"])',
    );
    const automatic = view.querySelector<HTMLInputElement>('[data-setting="automatic"]')!;
    const error = view.querySelector<HTMLElement>("[role=alert]")!;
    const body = view.querySelector<HTMLElement>(".settings-body")!;
    for (const link of view.querySelectorAll<HTMLButtonElement>(".model-link")) {
      link.onclick = () => {
        const top = body.scrollTop;
        close.click();
        configure(link.hasAttribute("data-model") ? "models" : "tables", () => {
          if (!opener.isConnected) return;
          panel.append(view);
          showSheet(view);
          view.querySelector<HTMLInputElement>('[data-setting="schemaAccess"]')!.checked =
            profile.settings.schemaAccess;
          if (state) update(state);
          body.scrollTop = top;
          link.focus({ preventScroll: true });
        });
      };
    }
    automatic.disabled = true;
    explain(view.querySelector(".help-auto")!);
    if (state) update(state);
    view.oncancel = (event) => {
      event.preventDefault();
      if (!view.inert) close.click();
    };
    close.onclick = () => {
      view.close();
      view.remove();
      opener.focus();
      changed();
    };
    close.focus();
    async function save(control: HTMLInputElement | HTMLSelectElement) {
      const flag = control.dataset.setting as keyof Settings;
      const value = control instanceof HTMLInputElement ? control.checked : Number(control.value);
      error.hidden = true;
      view.inert = true;
      try {
        await saveSettings(profile, { [flag]: value });
        if (flag === "autoStopMinutes")
          setText(
            control.closest(".set-row")!.querySelector(".set-desc"),
            limitDescription(profile.settings.autoStopMinutes, true),
          );
        if (profile.settings.schemaAccess) closed = true;
        refresh();
      } catch {
        if (control instanceof HTMLInputElement) control.checked = !!profile.settings[flag];
        else control.value = String(profile.settings[flag]);
        control.closest(".set-row")?.after(error);
        error.hidden = false;
      } finally {
        view.inert = false;
        control.focus({ preventScroll: true });
      }
    }
    for (const control of controls) control.onchange = () => save(control);
  }
  gear.onclick = () => open(gear);
  return (snapshot?: Snapshot) => (snapshot ? update(snapshot) : void loadCatalog());
}
