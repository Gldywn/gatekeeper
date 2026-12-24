import logo from "../../ui/src/assets/gatekeeper-logo.svg?url";
import { checkIcon, chevronDown, chevronLeft, xIcon } from "../../ui/src/icons";

function pattern() {
  const cells = [];
  const gold = new Set(["6,1", "8,0", "5,3", "8,3", "10,1", "3,2"]);
  for (let r = -1; r < 6; r++) {
    for (let c = 0; c < 14; c++) {
      const k = `${c},${r}`;
      const x = 18 + c * 31 + (r % 2 ? 15.5 : 0),
        y = 4 + r * 27;
      const color = k === "6,1" ? "#ffc963" : gold.has(k) ? "#d39b49" : "#d4d4e0";
      const fill = k === "6,1" ? 0.52 : gold.has(k) ? 0.18 : ((c * 11 + r * 7 + 50) % 4) * 0.022;
      const stroke = k === "6,1" ? 0.8 : gold.has(k) ? 0.4 : 0.072;
      cells.push(
        `<use href="#cell" x="${x}" y="${y}" color="${color}" fill-opacity="${fill}" stroke-opacity="${stroke}"/>`,
      );
    }
  }
  return `<svg class="relief" width="420" height="150" viewBox="0 0 420 150" aria-hidden="true"><defs><path id="cell" d="M-2 -15.6Q0 -16.8 2 -15.6L12 -9.8Q14 -8.6 14 -6.3V6.3Q14 8.6 12 9.8L2 15.6Q0 16.8 -2 15.6L-12 9.8Q-14 8.6 -14 6.3V-6.3Q-14 -8.6 -12 -9.8Z" fill="currentColor" stroke="currentColor"/></defs>${cells.join("")}</svg>`;
}

// Replacing an unchanged text node can invalidate the whole filtered surface.
export function setText(node: Element | null, value: string) {
  if (node && node.textContent !== value) node.textContent = value;
}

export const relief = pattern();
export const updateAvailable = "An update is available.";
export const failure = `<div role="alert" hidden class="warning failure">Changes couldn’t be saved. Try again.</div>`;
// The mark of a running query, for a wait that has no progress bar. The text beside it, or the
// control it holds, already says what for.
export const spinner = '<span class="spin" aria-hidden="true"></span>';
// For a wait that can also be over at once.
export const lateSpinner = '<span class="spin late" aria-hidden="true"></span>';
const brand = `<span class="panel-head-ico"><img alt="" src="${logo}"></span>`;
type Heading = {
  back?: string;
  mark?: string;
  context?: string;
  actions?: string;
  id?: string;
  close?: string;
};

export type Back = { label: string; go: () => void };

const backButton = (label: string) =>
  `<button type="button" class="plain back" aria-label="Back to ${label}">${chevronLeft}</button>`;

export function addBack(root: HTMLElement, { label, go }: Back) {
  const head = root.querySelector(".panel-head")!;
  head.insertAdjacentHTML("afterbegin", backButton(label));
  head.querySelector<HTMLButtonElement>(".back")!.onclick = go;
}

export function heading(
  name: string,
  { back, mark = brand, context, actions = "", id = "heading", close = "Close" }: Heading = {},
) {
  const previous = back ? backButton(back) : "";
  return `<div class="panel-head">${relief}${previous}${mark}
    <span class="panel-title" id="${id}">${name}</span>${actions}
    ${context ? `<small class="panel-context">${context}</small>` : ""}
    <button type="button" class="plain close" data-close aria-label="${close}">${xIcon}</button></div>`;
}

export const refreshIcon =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5v6h6M3 11a9 9 0 1 1 1.6 6"/></svg>';
const colors = ["Graphite", "Honey", "Rose", "Mint", "Sky", "Iris"] as const;
export type Color = (typeof colors)[number];
export const selector = `<button type="button" class="tone-selector" aria-haspopup="dialog"><i></i>${chevronDown}</button>`;

export function palette(root: HTMLElement, initial: Color = "Graphite") {
  const trigger = root.querySelector<HTMLButtonElement>(".tone-selector")!;
  let color = initial;
  function show(next: Color) {
    color = next;
    trigger.dataset.color = color;
    trigger.title = `Connection color: ${color}`;
    trigger.setAttribute("aria-label", trigger.title);
  }
  show(initial);
  trigger.onclick = () => {
    const dialog = document.createElement("dialog");
    dialog.id = "palette";
    dialog.setAttribute("aria-label", "Connection color");
    dialog.innerHTML = `<header><strong>Connection color</strong><span>${color === "Graphite" ? "Default" : color}</span></header><div>${colors.map((c) => `<button type="button" title="${c}" data-color="${c}" aria-label="${c}" aria-pressed="${c === color}"><i>${checkIcon}</i></button>`).join("")}</div>`;
    document.body.append(dialog);
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      dialog.style.top = `${rect.bottom + 7}px`;
      dialog.style.left = `${Math.max(12, Math.min(innerWidth - 248, rect.left + rect.width / 2 - 118))}px`;
    };
    dialog.onclose = () => {
      window.removeEventListener("resize", position);
      dialog.remove();
    };
    dialog.onclick = (e) => {
      if (e.target === dialog) {
        dialog.close();
        return;
      }
      const button = e.target instanceof Element && e.target.closest("button");
      if (!button) return;
      dialog.close();
      show(button.dataset.color as Color);
    };
    position();
    window.addEventListener("resize", position);
    dialog.showModal();
  };
  return () => color;
}
