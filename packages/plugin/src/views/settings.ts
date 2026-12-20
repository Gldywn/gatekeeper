import type { RiskMode } from "../../../sql/src/mode";
import type { EvaluatorSettings } from "../../../ui/src/evaluator";
import { escapeHtml, withSqlKeywords } from "../../../ui/src/html";
import { gearIcon, schemaIcon, xIcon } from "../../../ui/src/icons";
import { autoSettingsHtml, evaluatorPageHtml, SAVED_KEY_MASK } from "../../../ui/src/render/auto";
import { modeDropdown, switchInput } from "../../../ui/src/render/controls";
import { takeOver } from "../modal";
import { AUTO_STOP_OPTIONS, RECENTLY_RESOLVED_OPTIONS, type Settings } from "../settings";

interface SettingsViewDeps {
  root: HTMLElement;
  settings: () => Settings;
  mode: () => RiskMode;
  auto?: () => boolean;
  keySaved?: () => boolean;
  evaluator?: () => EvaluatorSettings | undefined;
  version?: () => string;
  macShowcase?: string;
}

export interface ToggleSpec {
  key: keyof Settings;
  name: string;
  desc: string;
  // A tiny sample rendered in the detection's own on-card style, so its effect reads
  // at a glance next to the name.
  example?: { text: string; cls: string };
}

// The tables and columns a query reads are always resolved and shown (2026-09-21
// decision); only what is highlighted on top of them stays a preference.
export const DETECTION_TOGGLES: ToggleSpec[] = [
  {
    key: "piiFlagging",
    name: "PII flagging",
    desc: "Highlight person-data columns the agent will receive.",
    example: { text: "email", cls: "pii" },
  },
  {
    key: "clientFlagging",
    name: "Client-data flagging",
    desc: "Highlight company and commercial columns the agent will receive.",
    example: { text: "company", cls: "client" },
  },
];

// Owns the settings overlay (#settings): the same .detail chrome as the activity and
// detail views. Renders on open from the live Settings; the app's delegated change
// handler persists and re-syncs, so this never rebuilds mid-edit.
export class SettingsView {
  private readonly root: HTMLElement;
  private readonly settings: () => Settings;
  private readonly mode: () => RiskMode;
  private readonly auto: () => boolean;
  private readonly keySaved: () => boolean;
  private readonly evaluator: () => EvaluatorSettings | undefined;
  private readonly version: () => string;
  private readonly macShowcase: string;
  private release: (() => void) | undefined;
  // The evaluator page replaces Settings in the same dialog rather than opening a second one.
  private page: "main" | "evaluator" = "main";

  constructor(deps: SettingsViewDeps) {
    this.root = deps.root;
    this.settings = deps.settings;
    this.mode = deps.mode;
    this.auto = deps.auto ?? (() => false);
    this.keySaved = deps.keySaved ?? (() => false);
    this.evaluator = deps.evaluator ?? (() => undefined);
    this.version = deps.version ?? (() => "");
    this.macShowcase = deps.macShowcase ?? "";
  }

  // Callers that open on one section focus it after this; the rest start on the close control.
  // Reopened in place (a reset), it keeps a focus that was inside on that same control.
  open(): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (!panel) {
      return;
    }
    const inside = panel.contains(panel.ownerDocument?.activeElement ?? null);
    if (panel.hidden) {
      // The focus returns to the control that opened Settings, else to the gear.
      this.release = takeOver(panel, () => this.root.querySelector<HTMLElement>("#settingsGear"));
      this.page = "main";
    }
    const fresh = panel.hidden || inside;
    panel.innerHTML = this.render();
    panel.hidden = false;
    if (fresh) panel.querySelector<HTMLElement>("[data-close]")?.focus({ preventScroll: true });
  }

  // Opens Settings on the evaluator page, on one of its controls or on its back button.
  openEvaluator(focusId?: string): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (!panel) return;
    if (panel.hidden) this.open();
    this.page = "evaluator";
    panel.innerHTML = this.render();
    this.focus(focusId);
  }

  // Back from the evaluator page to Settings, on the evaluator line. False when Settings was
  // already showing, so Escape closes it instead.
  back(): boolean {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (!panel || panel.hidden || this.page !== "evaluator") return false;
    this.page = "main";
    panel.innerHTML = this.render();
    panel.querySelector<HTMLElement>("[data-evaluator-open]")?.focus({ preventScroll: true });
    return true;
  }

  // Redraws the open page after a change, the focus back on the control that had it.
  refresh(focusId = this.root.ownerDocument.activeElement?.id): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (!panel || panel.hidden) return;
    const message = panel.querySelector<HTMLElement>("[data-ev-message]");
    const kept = message
      ? { text: message.textContent ?? "", tone: message.dataset.tone ?? "" }
      : null;
    panel.innerHTML = this.render();
    const note = panel.querySelector<HTMLElement>("[data-ev-message]");
    if (note && kept) {
      note.textContent = kept.text;
      note.dataset.tone = kept.tone;
    }
    if (focusId) this.focus(focusId);
  }

  // A key saved or removed later updates only the key's own controls: a full redraw would wipe
  // a field the user is still typing in, and the field being typed in keeps its draft.
  showKey(saved: boolean): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (!panel || panel.hidden) return;
    const input = panel.querySelector<HTMLInputElement>("#autoKey");
    if (
      input &&
      input !== panel.ownerDocument.activeElement &&
      (input.value === "" || input.value === SAVED_KEY_MASK)
    )
      input.value = saved ? SAVED_KEY_MASK : "";
    const remove = panel.querySelector<HTMLElement>("[data-key-remove]");
    if (remove) remove.hidden = !saved;
  }

  focus(id?: string): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    // The provider radios share one name: the checked one, or the first, takes the focus.
    const target =
      id === "evProvider"
        ? (panel?.querySelector<HTMLElement>('[data-ev-field="provider"]:checked') ??
          panel?.querySelector<HTMLElement>('[data-ev-field="provider"]'))
        : id
          ? panel?.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
          : panel?.querySelector<HTMLElement>("[data-evaluator-back]");
    target?.focus({ preventScroll: false });
  }

  close(): void {
    const panel = this.root.querySelector<HTMLDivElement>("#settings");
    if (panel && !panel.hidden) {
      panel.hidden = true;
      panel.innerHTML = "";
      this.page = "main";
      this.release?.();
      this.release = undefined;
    }
  }

  private render(): string {
    return this.page === "evaluator"
      ? evaluatorPageHtml(this.evaluator(), this.keySaved())
      : this.html();
  }

  private html(): string {
    const s = this.settings();
    return `
      <div class="detail-card settings-card" role="dialog" aria-modal="true" aria-labelledby="settingsTitle">
        <div class="panel-head">
          <span class="panel-head-ico">${gearIcon}</span>
          <span class="panel-title" id="settingsTitle">Settings</span>
          <button class="detail-close" type="button" data-close aria-label="Close settings">${xIcon}</button>
        </div>
        <div class="starbar">
          <span class="ghtile"><svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg></span>
          <div class="starbar-txt">
            <div class="starbar-t1">Enjoying Gatekeeper?</div>
            <div class="starbar-t2">A star helps others find it, and lets you follow releases.</div>
            <div class="starbar-t2">It's open source and open to contributions, pull requests welcome.</div>
          </div>
          <button class="starbtn" type="button" data-gh-star><svg class="star" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>Star</button>
        </div>
        <section class="set-group">
          ${groupHead("Access")}
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Execution mode</span>
              <span class="set-desc">Which statements can run once you approve.</span>
              <span class="set-note">Resets to read-only on load or a connection switch.</span>
            </div>
            <span class="set-control" id="modeCtlSettings">${modeDropdown(this.mode())}</span>
          </div>
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Double confirmation</span>
              <span class="set-desc">Ask for a second one-click confirmation, showing the statement, before an approved write or destructive query runs.</span>
              <span class="set-note">Reads never prompt.</span>
            </div>
            <span class="set-control">${switchInput("confirmWrites", "Double confirmation", s.confirmWrites)}</span>
          </div>
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Auto-stop long queries</span>
              <span class="set-desc">Ask the database to cancel an approved query once it has run this long on this connection.</span>
              <span class="set-note">PostgreSQL and MySQL only.</span>
            </div>
            <span class="set-control">${autoStopSelectHtml(s.autoStopMinutes)}</span>
          </div>
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Auto-deny heavy queries</span>
              <span class="set-desc">Reject queries flagged as heavy without waiting for manual review.</span>
              <span class="set-note">Table sizes and indexes are checked on PostgreSQL only.</span>
            </div>
            <span class="set-control">${switchInput("autoDenyHeavy", "Auto-deny heavy queries", s.autoDenyHeavy)}</span>
          </div>
          <div id="autoSettings" data-on="${this.auto()}">${autoSettingsHtml(this.auto(), this.evaluator())}</div>
          <div class="set-row recommend">
            <div class="set-text">
              <span class="set-name"><span class="set-ico">${schemaIcon}</span>Schema access <span class="set-rec">recommended</span></span>
              <span class="set-desc">Give connected agents your database structure (tables, columns, types, keys) so they write more accurate, valid SQL instead of guessing names. Never exposes any row data. <span class="set-note">Off by default.</span></span>
            </div>
            <span class="set-control">${switchInput("schemaAccess", "Schema access", s.schemaAccess)}</span>
          </div>
        </section>
        <section class="set-group">
          ${groupHead("Detection")}
          <p class="set-desc">Display preferences only. Auto mode always checks sensitive sources and inputs.</p>
          ${DETECTION_TOGGLES.map((t) => toggleRow(t, s)).join("")}
        </section>
        <section class="set-group">
          ${groupHead("History")}
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Recently resolved</span>
              <span class="set-desc">How many of the latest decisions the Queue shows.</span>
              <span class="set-note">Every decision stays in the Audit Trail with its rows, encrypted on this machine.</span>
            </div>
            <span class="set-control">${selectHtml(s.recentlyResolved)}</span>
          </div>
        </section>
        <section class="set-group" id="versionSettings" tabindex="-1">${this.version()}</section>
        ${this.macShowcase}
        <section class="set-group danger-zone">
          <div class="set-group-head"><span class="set-group-name">Danger zone</span></div>
          <div class="set-row">
            <div class="set-text">
              <span class="set-name">Reset all settings</span>
              <span class="set-desc">Restore every setting on this connection to its default. This can't be undone.</span>
            </div>
            <button class="dz-reset" type="button" data-reset-settings>Reset to defaults</button>
          </div>
        </section>
      </div>`;
  }
}

function groupHead(name: string): string {
  return `<div class="set-group-head"><span class="set-group-name">${name}</span></div>`;
}

// The detection's sample in its own on-card style, beside its name.
export function exampleChip(t: Pick<ToggleSpec, "example">): string {
  return t.example
    ? `<span class="set-ex ${t.example.cls}">${escapeHtml(t.example.text)}</span>`
    : "";
}

function toggleRow(t: ToggleSpec, s: Settings): string {
  const example = exampleChip(t);
  return `
          <div class="set-row">
            <div class="set-text">
              <span class="set-name-line"><span class="set-name">${escapeHtml(t.name)}</span>${example}</span>
              <span class="set-desc">${withSqlKeywords(t.desc)}</span>
            </div>
            <span class="set-control">${switchInput(t.key, t.name, Boolean(s[t.key]))}</span>
          </div>`;
}

function selectHtml(value: number): string {
  const opts = RECENTLY_RESOLVED_OPTIONS.map(
    (n) => `<option value="${n}"${n === value ? " selected" : ""}>${n}</option>`,
  ).join("");
  return `<select class="set-select" data-setting="recentlyResolved" aria-label="Recently resolved count">${opts}</select>`;
}

function autoStopSelectHtml(value: number): string {
  const opts = AUTO_STOP_OPTIONS.map(
    (n) =>
      `<option value="${n}"${n === value ? " selected" : ""}>${n ? `${n} min` : "Never"}</option>`,
  ).join("");
  return `<select class="set-select" data-setting="autoStopMinutes" aria-label="Auto-stop long queries after">${opts}</select>`;
}
