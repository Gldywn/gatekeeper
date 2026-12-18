import { checkIcon, xCircleIcon } from "../../plugin/src/icons";
import { resultsDialogHtml } from "../../plugin/src/render/detail";
import { mountResultGrid } from "../../plugin/src/render/grid";
import { resultCsv, resultMarkdown } from "../../plugin/src/render/resultexport";
import type { HistItem } from "../../plugin/src/types";
import { relief } from "./appearance";

export type Result = {
  fields: { name: string; typeOid: number }[];
  rows: (string | null)[][];
  truncated: boolean;
  rowCount: number | null;
};

export function positional(data: Result) {
  return {
    fields: data.fields.map((_, i) => ({ name: `c${i}` })),
    rows: data.rows.map((cells) => Object.fromEntries(cells.map((cell, i) => [`c${i}`, cell]))),
    truncated: data.truncated,
    rowCount: data.rowCount,
  };
}

export function formatted(format: string, data: Result, table = positional(data)) {
  const labels = data.fields.map((f) => f.name);
  if (format === "csv") return resultCsv(table, labels);
  if (format === "md") return resultMarkdown(table, labels);
  const { fields, rows, truncated, rowCount } = data;
  return `${JSON.stringify({ fields, rows, truncated, rowCount })}\n`;
}

export function showGrid(
  pane: HTMLElement,
  item: HistItem,
  data: Result,
  table: ReturnType<typeof positional>,
  showQueue: () => void,
) {
  const wrapper = pane.querySelector<HTMLElement>("#detail-grid")!;
  const find = (s: string) => wrapper.querySelector<HTMLElement>(s)!;
  const grid = mountResultGrid(
    find("[data-result-grid]"),
    table,
    Math.max(150, pane.clientHeight - 225),
    { pager: find("[data-grid-pager]"), count: find("[data-grid-count]"), separator: "-" },
    data.fields.map((f) => f.name),
  );
  let trigger: HTMLElement | undefined;
  const closeMenu = () => {
    if (!trigger) return;
    trigger.setAttribute("aria-expanded", "false");
    trigger.parentElement!.querySelector<HTMLElement>("[data-flyout-menu]")!.hidden = true;
    trigger = undefined;
  };
  const outside = (e: Event) => {
    if (e.target instanceof Element && !wrapper.contains(e.target)) closeMenu();
  };
  document.addEventListener("pointerdown", outside);
  document.addEventListener("focusin", outside);
  const marker = document.createComment("");
  wrapper.before(marker);
  const overlay = document.createElement("dialog");
  overlay.className = "detail results-overlay";
  overlay.hidden = true;
  pane.append(overlay);
  const zoom = find("[data-result-zoom]");
  const close = () => {
    closeMenu();
    marker.after(wrapper);
    overlay.close();
    overlay.hidden = true;
    overlay.replaceChildren();
    grid.redraw();
    zoom.focus({ preventScroll: true });
  };
  overlay.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  zoom.onclick = () => {
    closeMenu();
    const count = pane.closest("#inbox")!.querySelector("#queueCount")!;
    overlay.innerHTML = resultsDialogHtml(item, Number(count.textContent), "postgresql");
    overlay.querySelector(".panel-head")!.insertAdjacentHTML("afterbegin", relief);
    overlay.querySelector(".results-card")!.append(wrapper);
    overlay.querySelector<HTMLElement>("[data-results-close]")!.onclick = close;
    overlay.querySelector<HTMLElement>("[data-results-queue]")!.onclick = () => {
      close();
      showQueue();
    };
    overlay.hidden = false;
    overlay.showModal();
    grid.redraw();
    find(".tabulator-tableholder")?.focus({ preventScroll: true });
  };
  wrapper.onkeydown = (e) => {
    if (trigger && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      trigger.focus();
      closeMenu();
    }
  };
  wrapper.onclick = async (e) => {
    if (!(e.target instanceof Element)) return;
    const target = e.target.closest<HTMLElement>("[data-flyout-trigger]");
    const option = e.target.closest<HTMLElement>("[data-flyout-action]");
    const previous = trigger;
    closeMenu();
    if (target && target !== previous) {
      trigger = target;
      target.setAttribute("aria-expanded", "true");
      const menu = target.parentElement!.querySelector<HTMLElement>("[data-flyout-menu]")!;
      menu.hidden = false;
      menu.querySelector("button")?.focus();
    }
    if (!option || !previous || previous.hasAttribute("aria-busy")) return;
    previous.focus();
    previous.setAttribute("aria-busy", "true");
    const format = option.dataset.flyoutFmt!;
    const icon = previous.querySelector<HTMLElement>("[data-flyout-ico]") ?? previous;
    const original = icon.innerHTML;
    try {
      const ok = await window.__TAURI__.core.invoke("shell", {
        action: option.dataset.flyoutAction,
        format,
        data: formatted(format, data, table),
      });
      if (!ok) return;
      if (format !== "md") return;
      icon.innerHTML = checkIcon;
    } catch {
      icon.innerHTML = xCircleIcon;
    } finally {
      previous.removeAttribute("aria-busy");
    }
    window.setTimeout(() => {
      icon.innerHTML = original;
    }, 1200);
  };
  return () => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("focusin", outside);
    if (overlay.open) overlay.close();
    overlay.remove();
    grid.destroy();
  };
}
