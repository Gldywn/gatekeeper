import { finishSignals, signal } from "./motion";
import "./results.css";
import type { RowComponent } from "tabulator-tables";
import { unnamedPg } from "../../sql/src/pg/inspect";
import { formatCount } from "../../ui/src/html";
import { arrowUpRight, checkIcon, chevronRight, xCircleIcon } from "../../ui/src/icons";
import { resultsDialogHtml } from "../../ui/src/render/detail";
import { mountResultGrid } from "../../ui/src/render/grid";
import { resultCsv, resultMarkdown } from "../../ui/src/render/resultexport";
import type { HistItem } from "../../ui/src/types";
import { relief } from "./appearance";
import { positional, type Result, rowFields, rowReader, rowTarget } from "./result-row";

export function formatted(format: string, data: Result, table = positional(data)) {
  const labels = data.fields.map((f) => f.name);
  if (format === "csv") {
    // PostgreSQL int2, int4, int8, numeric, float4 and float8 arrive as text.
    const numeric = data.fields.map(({ typeOid }) =>
      [21, 23, 20, 1700, 700, 701].includes(typeOid),
    );
    return resultCsv(table, labels, numeric);
  }
  if (format === "md") return resultMarkdown(table, labels);
  const { fields, rows, truncated, rowCount, affectedRows } = data;
  return `${JSON.stringify({ fields, rows, truncated, rowCount, affectedRows })}\n`;
}

export function showGrid(
  pane: HTMLElement,
  item: HistItem,
  data: Result,
  table: ReturnType<typeof positional>,
  showQueue: () => void,
) {
  const unnamed = unnamedPg(
    item.sql,
    data.fields.map((f) => f.name),
  );
  const labels = data.fields.map((field, i) =>
    unnamed.has(i) ? { ...field, name: `Column ${i + 1}`, unnamed: true } : field,
  );
  const wrapper = pane.querySelector<HTMLElement>(".res")!;
  const find = (s: string) => wrapper.querySelector<HTMLElement>(s)!;
  let order: RowComponent[] = [];
  let selected: RowComponent | undefined;
  let expandedHere = false;
  const reader = rowReader(
    data.rows.length,
    wrapper.parentElement!.querySelector(".dt-quiet"),
    (step) => {
      if (selected) navigate(selected, step, true);
    },
    closeRow,
  );
  const grid = mountResultGrid(
    find("[data-result-grid]"),
    table,
    Math.max(150, pane.clientHeight - 225),
    { pager: find("[data-grid-pager]"), count: find("[data-grid-count]") },
    labels,
    {
      title: "",
      width: 30,
      minWidth: 30,
      frozen: true,
      headerSort: false,
      resizable: false,
      tooltip: false,
      formatter(cell) {
        const row = cell.getRow();
        const button = document.createElement("button");
        button.type = "button";
        button.className = "open-row";
        button.title = "Open row";
        button.innerHTML = arrowUpRight + chevronRight;
        label(button, row);
        button.onclick = (e) => {
          if (selected !== row || e.detail < 2) openRow(row);
        };
        button.onkeydown = (e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          e.stopPropagation();
          navigate(row, e.key === "ArrowUp" ? -1 : 1, false);
        };
        return button;
      },
    },
  );
  function label(button: HTMLButtonElement, row: RowComponent) {
    button.setAttribute("aria-label", `Open row ${formatCount(order.indexOf(row) + 1)}`);
  }
  function tabStop() {
    const visible = grid.getRows("visible");
    const active =
      visible.find((row) => row.getElement().contains(document.activeElement)) ??
      (selected && visible.includes(selected) ? selected : visible[0]);
    for (const button of wrapper.querySelectorAll<HTMLButtonElement>(".open-row"))
      button.tabIndex = active?.getElement().contains(button) ? 0 : -1;
  }
  // A horizontal scrollbar takes space from the last preview row on some displays.
  const scrollbar = pane.classList.contains("partial")
    ? new ResizeObserver(([{ target }]) => {
        if (wrapper.parentElement !== pane) return;
        const holder = target as HTMLElement;
        pane.style.setProperty("--scrollbar", `${holder.offsetHeight - holder.clientHeight}px`);
      })
    : undefined;
  // A column that ends right at the edge would hide that others follow.
  grid.on("tableBuilt", () => {
    scrollbar?.observe(find(".tabulator-tableholder"));
    const { clientWidth, scrollWidth } = find(".tabulator-tableholder");
    if (!pane.classList.contains("grid-slot") || scrollWidth <= clientWidth + 1) return;
    const columns = grid.getColumns().filter((column) => column.getField());
    const ends = columns.map((column) => {
      const { offsetLeft, offsetWidth } = column.getElement();
      return offsetLeft + offsetWidth;
    });
    if (ends.some((end) => Math.abs(end - clientWidth) < 20))
      columns[0]!.setWidth(columns[0]!.getWidth() + 40);
  });
  grid.on("scrollVertical", tabStop);
  grid.on("renderComplete", () => {
    for (const row of grid.getRows("display")) {
      const button = row.getElement().querySelector<HTMLButtonElement>(".open-row");
      if (button) label(button, row);
    }
    tabStop();
  });
  grid.on("dataSorted", (_, rows) => {
    order = rows;
    const row = selected;
    if (row)
      queueMicrotask(() => {
        if (selected && wrapper.isConnected) navigate(row, 0, true);
      });
  });
  const inCell = (e: Event) => e.target instanceof Element && e.target.closest(".tabulator-cell");
  // The reader can appear under the second press. Allow drag selection on the first.
  let press: { x: number; y: number } | undefined;
  wrapper.addEventListener("mousedown", (e) => {
    if (e.detail < 2) press = inCell(e) ? { x: e.clientX, y: e.clientY } : undefined;
    else if (press || inCell(e)) e.preventDefault();
  });
  // Tabulator selects the cell itself, after its own callback. Its parent hears the event last.
  wrapper.addEventListener("dblclick", (e) => {
    if (inCell(e)) getSelection()?.removeAllRanges();
  });
  grid.on("cellClick", (e, cell) => {
    if (!overlay.open || !cell.getField() || trigger || e.detail > 1) return;
    // A stationary click on selected text can clear the old selection after the click event.
    const moved = e.detail === 1 && press && (e.clientX !== press.x || e.clientY !== press.y);
    if ((moved || e.shiftKey) && getSelection()?.isCollapsed === false) return;
    openRow(cell.getRow(), cell.getField());
  });
  grid.on("cellDblClick", (_, cell) => {
    if (!overlay.open && cell.getField()) openRow(cell.getRow(), cell.getField());
  });
  grid.on("columnMoved", () => {
    if (selected) render(selected);
  });
  grid.on("pageLoaded", () => {
    if (!selected) return;
    const page = grid.getRows("display");
    if (!page.includes(selected)) render(page[0]);
  });
  function render(row: RowComponent, target?: string) {
    selected?.getElement().classList.remove("reading");
    selected = row;
    row.getElement().classList.add("reading");
    const keys = grid.getColumns().flatMap((column) => column.getField() || []);
    reader.render(order.indexOf(row), rowFields(labels, keys, row.getData()), target);
  }
  function reveal(row: RowComponent, focus: boolean) {
    // Scrolling to a page's first row clears both axes in Tabulator's virtual renderer.
    const holder = find(".tabulator-tableholder");
    const left = holder.scrollLeft;
    void row.scrollTo("nearest", false);
    holder.scrollLeft = left;
    if (focus)
      row
        .getElement()
        .querySelector<HTMLButtonElement>(".open-row")
        ?.focus({ preventScroll: true });
    tabStop();
  }
  function navigate(row: RowComponent, step: number, reading: boolean) {
    const target = rowTarget(order, row, step, Number(grid.getPageSize()));
    if (!target) return;
    if (reading) render(target.row);
    // Local pagination renders synchronously and emits pageLoaded before returning.
    if (target.page !== grid.getPage()) void grid.setPage(target.page);
    reveal(target.row, !reading);
    if (reading && !reader.panel.querySelector(".row-step button:enabled:focus"))
      reader.values.focus({ preventScroll: true });
  }
  function openRow(row: RowComponent, field?: string) {
    closeMenu();
    if (!selected) {
      expandedHere = !overlay.open;
      if (expandedHere) enlarge();
      wrapper.append(reader.panel);
      grid.redraw();
    }
    render(row, field);
    reveal(row, false);
    reader.values.focus({ preventScroll: true });
  }
  function removeReader() {
    selected?.getElement().classList.remove("reading");
    selected = undefined;
    reader.panel.remove();
    reader.values.querySelector("dl")!.replaceChildren();
  }
  function closeRow() {
    const row = selected;
    if (!row) return;
    // With other rows to read, only the detail closes.
    if (expandedHere && order.length === 1) close();
    else {
      removeReader();
      grid.redraw();
    }
    // Let Tabulator finish its resize pass, which detaches the row from the DOM.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!selected && wrapper.isConnected) reveal(row, true);
      }),
    );
  }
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
    removeReader();
    marker.after(wrapper);
    overlay.close();
    overlay.hidden = true;
    overlay.replaceChildren();
    grid.redraw();
    // The preview has no vertical scrollbar. Show entries from the start of the selected page.
    if (pane.classList.contains("partial")) find(".tabulator-tableholder").scrollTop = 0;
    zoom.focus({ preventScroll: true });
  };
  // With no focused control Escape targets the body. The dialog's cancel event may be too late.
  const escapeRow = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !selected || e.defaultPrevented) return;
    if (e.target !== document.body && !overlay.contains(e.target as Node)) return;
    e.preventDefault();
    closeRow();
  };
  document.addEventListener("keydown", escapeRow);
  overlay.oncancel = (e) => {
    e.preventDefault();
    if (selected && e.cancelable) closeRow();
    else close();
  };
  zoom.onclick = enlarge;
  function enlarge() {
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
    finishSignals();
    overlay.hidden = false;
    overlay.showModal();
    signal(overlay.querySelector(".results-card"), "edge");
    grid.redraw();
    find(".tabulator-tableholder")?.focus({ preventScroll: true });
  }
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
    document.removeEventListener("keydown", escapeRow);
    if (overlay.open) overlay.close();
    overlay.remove();
    scrollbar?.disconnect();
    grid.destroy();
  };
}
