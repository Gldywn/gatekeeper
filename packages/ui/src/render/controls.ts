import type { ModeNeeds, RiskMode } from "../../../sql/src/mode";
import { escapeHtml, withSqlKeywords } from "../html";
import { alertTriangleIcon, checkIcon, chevronDown, pencilIcon, shieldCheckIcon } from "../icons";

export interface FlyoutOption {
  fmt: string;
  icon: string;
  name: string;
}

// A compact trigger + format popover, shared by the audit-trail export and the result
// copy/export controls. Each option carries the action and key, so the app's delegated
// click handler stays stateless; the app wires open/close on the data-flyout-* hooks.
export function flyoutMenu(
  action: string,
  key: string,
  triggerIcon: string,
  triggerLabel: string,
  options: FlyoutOption[],
): string {
  const k = escapeHtml(key);
  const opts = options
    .map(
      (o) =>
        `<button class="flyout-opt" type="button" role="menuitem" data-flyout-action="${action}" data-flyout-key="${k}" data-flyout-fmt="${o.fmt}">${o.icon}${o.name}<span class="flyout-ext">.${o.fmt}</span></button>`,
    )
    .join("\n                ");
  return `<span class="flyout-wrap">
              <button class="flyout" type="button" data-flyout-trigger="${k}" aria-haspopup="menu" aria-expanded="false">${triggerIcon}${triggerLabel}<span class="flyout-chev">${chevronDown}</span></button>
              <div class="flyout-menu" data-flyout-menu role="menu" hidden>
                ${opts}
              </div>
            </span>`;
}

// A real, persisted toggle: an appearance:none checkbox styled as a track+knob. Its
// data-setting maps it to a Settings key; the app's delegated change handler persists it.
export function switchInput(
  setting: string,
  ariaLabel: string,
  checked: boolean,
  { disabled, describedBy }: { disabled?: boolean; describedBy?: string } = {},
): string {
  return `<input class="switch" type="checkbox" role="switch" data-setting="${setting}" aria-label="${escapeHtml(ariaLabel)}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}${describedBy ? ` aria-describedby="${escapeHtml(describedBy)}"` : ""} />`;
}

interface ModeOption {
  mode: RiskMode;
  risk: "ro" | "rw" | "full";
  name: string;
  allow: string;
}

// The risk dot escalates green -> amber -> red as the mode widens. Raising the mode
// needs confirmation (the app wires it); dropping applies immediately.
const MODE_OPTIONS: ModeOption[] = [
  { mode: "read", risk: "ro", name: "Read-only", allow: "SELECT only" },
  { mode: "write", risk: "rw", name: "Write", allow: "adds INSERT, UPDATE" },
  { mode: "destructive", risk: "full", name: "Destructive", allow: "adds DELETE, DROP, TRUNCATE" },
];

const optionFor = (mode: RiskMode) => MODE_OPTIONS.find((m) => m.mode === mode) ?? MODE_OPTIONS[0];

// The modes as items of a menu, the armed one checked: real buttons, so Enter and Space pick
// one; the app moves between them with the arrow keys. Shared by the bar and Settings.
function modeItems(mode: RiskMode): string {
  return MODE_OPTIONS.map((m) => {
    const sel = m.mode === mode;
    const check = sel ? `<span class="dd-check">${checkIcon}</span>` : "";
    return `<button type="button" class="dd-opt${sel ? " sel" : ""}" role="menuitemradio" aria-checked="${sel}" tabindex="-1" data-mode-opt="${m.mode}">
              <span class="risk-dot ${m.risk}"></span>
              <span class="o-text"><span class="o-name">${m.name}</span><span class="o-allow">${withSqlKeywords(m.allow)}</span></span>
              ${check}
            </button>`;
  }).join("");
}

// The settings page's Execution mode: a styled (non-native) dropdown reflecting the live armed
// mode. The app wires open/close on [data-mode-trigger]/[data-mode-menu] and selection on
// [data-mode-opt].
export function modeDropdown(mode: RiskMode): string {
  const current = optionFor(mode);
  return `<span class="mode-dd">
            <button class="dd-trigger" type="button" data-mode-trigger aria-haspopup="menu" aria-expanded="false">
              <span class="risk-dot ${current.risk}"></span>
              <span class="t-name">${current.name}</span>
              <span class="chev">${chevronDown}</span>
            </button>
            <div class="dd-menu" data-mode-menu role="menu" aria-label="Execution mode" hidden>${modeItems(mode)}</div>
          </span>`;
}

const ACCESS_ICON: Record<RiskMode, string> = {
  read: shieldCheckIcon,
  write: pencilIcon,
  destructive: alertTriangleIcon,
};

// The bar's access selector: an icon button in the feature hints' shape whose glyph and tone
// name the armed mode, opening the same modes and, once one is armed, Double confirmation
// (`confirmRow`). Same wiring as modeDropdown.
export function accessSelector(mode: RiskMode, confirmRow: string): string {
  const label = `Access mode: ${optionFor(mode).name}`;
  return `<span class="mode-dd access" data-mode="${mode}">
        <button class="sa-hint access-btn" type="button" data-mode-trigger aria-haspopup="menu" aria-expanded="false" aria-controls="accessMenu" aria-label="${label}" title="${label}">${ACCESS_ICON[mode]}</button>
        <span id="accessCue" hidden></span>
        <div class="dd-menu access-menu" data-mode-menu hidden>
          <div class="pop-eyebrow" id="accessHead">Access</div>
          <div role="menu" id="accessMenu" aria-labelledby="accessHead">${modeItems(mode)}</div>
          <div class="access-confirm"${mode === "read" ? " hidden" : ""}>${confirmRow}</div>
        </div>
      </span>`;
}

type Need = "write" | "destructive";
const NEED_NAME: Record<Need, string> = { write: "Write", destructive: "Destructive" };

// The smallest raise that unblocks something: the button never points past what is needed.
export function cueLevel(needs: ModeNeeds): Need | null {
  return needs.write ? "write" : needs.destructive ? "destructive" : null;
}

const pendingQueries = (n: number) => (n === 1 ? "a pending query" : `${n} pending queries`);

// The button's description and the second line of its tooltip; empty when nothing waits.
export function accessCueText(needs: ModeNeeds): string {
  if (needs.write && needs.destructive) return "Pending queries require Write or Destructive mode.";
  const level = cueLevel(needs);
  return level
    ? `${NEED_NAME[level]} mode is required to approve ${pendingQueries(needs[level])}.`
    : "";
}

// The badge on the access button: the glyph of the mode to arm. `still` skips the entrance.
export function accessCueBadge(needs: ModeNeeds, still: boolean): string {
  const level = cueLevel(needs);
  if (!level) return "";
  return `<span class="access-cue${still ? " still" : ""}" data-need="${level}" aria-hidden="true">${ACCESS_ICON[level]}</span>`;
}

// The line under a mode in the access menu, for each mode some waiting query requires.
export function modeNeedLine(count: number): string {
  return `Required by ${pendingQueries(count)}.`;
}

// Applies the cue to the rendered access selector in place, so a queue update never closes the
// open menu, moves the focus or replays the badge's entrance.
export function patchAccessCue(wrap: HTMLElement, needs: ModeNeeds, still: boolean): void {
  const btn = wrap.querySelector<HTMLElement>(".access-btn");
  const desc = wrap.querySelector<HTMLElement>("#accessCue");
  if (!btn || !desc) return;
  const label = btn.getAttribute("aria-label") ?? "";
  const text = accessCueText(needs);
  btn.title = text ? `${label}\n${text}` : label;
  if (desc.textContent !== text) desc.textContent = text;
  if (text) btn.setAttribute("aria-describedby", "accessCue");
  else btn.removeAttribute("aria-describedby");

  const level = cueLevel(needs);
  const badge = btn.querySelector<HTMLElement>(".access-cue");
  if (!level) badge?.remove();
  else if (!badge || !still || badge.dataset.need !== level) {
    badge?.remove();
    btn.insertAdjacentHTML("beforeend", accessCueBadge(needs, still));
  }

  for (const opt of wrap.querySelectorAll<HTMLElement>("[data-mode-opt]")) {
    const mode = opt.dataset.modeOpt;
    const count = mode === "write" || mode === "destructive" ? needs[mode] : 0;
    const line = count ? modeNeedLine(count) : "";
    const note = opt.querySelector(".o-need");
    if ((note?.textContent ?? "") === line) continue;
    note?.remove();
    opt.querySelector(".dd-need")?.remove();
    if (!count) continue;
    opt
      .querySelector(".o-text")
      ?.insertAdjacentHTML("beforeend", `<span class="o-need">${line}</span>`);
    opt.insertAdjacentHTML(
      "beforeend",
      `<span class="dd-need" data-need="${mode}" aria-hidden="true">${ACCESS_ICON[mode as Need]}</span>`,
    );
  }
}
