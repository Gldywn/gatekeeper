import { type CellComponent, type ColumnDefinition, TabulatorFull } from "tabulator-tables";
import { classifyColumn } from "../../../sql/src/schema";
import { formatCount } from "../html";
import type { HistResult } from "../result";

// Only clipped-enough strings earn a hover tooltip, so short cells stay quiet.
const TOOLTIP_MIN_CHARS = 40;
const PAGE_SIZES = [10, 25, 50, 100];

// Display only: sorting, resize and reorder are read-only affordances. The caller sizes it to
// the pane that scrolls it, so the column headers stay in view once the pane reaches the grid.
export function mountResultGrid(
  host: HTMLElement,
  result: HistResult,
  maxHeight: number,
  // The result bar: Tabulator's pager mounts in `pager`, the position is written to `count`.
  bar?: { pager: HTMLElement; count: HTMLElement },
  labels?: { name: string; unnamed?: boolean }[],
  rowHeader?: ColumnDefinition,
): TabulatorFull {
  const table = new TabulatorFull(host, {
    data: result.rows,
    ...(rowHeader && { rowHeader }),
    columns: result.fields.map(({ name }, i) =>
      columnDef(name, labels?.[i]?.name, labels?.[i]?.unnamed),
    ),
    // fitColumns fills the overlay width so there's no dead gutter; many columns keep
    // their minWidth and scroll horizontally rather than squashing unreadably.
    layout: "fitColumns",
    maxHeight,
    movableColumns: true,
    // Treat a column name literally; a dotted DB column must not be read as a nested path.
    nestedFieldSeparator: false,
    // Client-side paging with the sizes the reviewer had before virtualization replaced it.
    pagination: true,
    paginationSize: 50,
    paginationSizeSelector: PAGE_SIZES,
    // In the bar, Tabulator drops its own counter (Page.js mounts it only without
    // paginationElement), so the position is written below from the page it loaded.
    ...(bar
      ? {
          paginationElement: bar.pager,
          paginationButtonCount: 3,
          // Arrows keep the bar on one line; the buttons keep their full titles for readers.
          langs: {
            default: {
              pagination: { first: "«", prev: "‹", next: "›", last: "»", page_size: "Rows" },
            },
          },
        }
      : { paginationCounter: "rows" }),
    columnDefaults: {
      formatter: (cell) => renderValue(cell.getValue() as string | null),
      tooltip: cellTooltip,
      resizable: true,
    },
  });
  if (bar) {
    const total = result.rows.length;
    const position = () => {
      const size = Number(table.getPageSize()) || total;
      const page = Number(table.getPage()) || 1;
      const from = total ? (page - 1) * size + 1 : 0;
      const to = Math.min(page * size, total);
      // A last page of one row reads "11 of 11", not "11-11 of 11".
      const span = from === to ? formatCount(to) : `${formatCount(from)}-${formatCount(to)}`;
      bar.count.textContent = `${span} of ${formatCount(total)}`;
      // One page needs no page buttons; the size choice stays while a smaller size would page.
      bar.pager.toggleAttribute("data-single", total <= size);
      bar.pager.hidden = total <= PAGE_SIZES[0];
    };
    table.on("tableBuilt", position);
    table.on("pageLoaded", position);
  }
  return table;
}

export function columnDef(field: string, name = field, unnamed = false): ColumnDefinition {
  return {
    title: name,
    // At 11.5px the mono face needs 7px per letter, plus padding and the sorter.
    minWidth: Math.max(80, Math.min(256, 42 + 7 * name.length)),
    // Tabulator writes a plain title as HTML, and a column name is whatever the query aliased.
    titleFormatter: () => span(unnamed ? "gk-col-name unnamed" : "gk-col-name", name),
    field,
    hozAlign: "left",
    headerHozAlign: "left",
    sorter: "string",
    // The pii/client accent rides the same cssClass that Tabulator applies to header and
    // cells, so a sensitive column reads at a glance in the result as it does in the flags.
    cssClass: classifyColumn(name) ?? undefined,
  };
}

// A DOM node (never innerHTML) so DB values can never inject markup.
function renderValue(value: string | null): HTMLElement {
  // A real SQL null: a muted chip, deliberately distinct from the string "NULL".
  return value === null ? span("gk-null", "NULL") : span("gk-text", value);
}

function span(className: string, text: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

// The hover expansion: the full string for a clipped long value, nothing for a short one.
export function cellTooltip(_event: Event, cell: CellComponent): HTMLElement | string {
  const value = cell.getValue() as string | null;
  // A node, never the string: Tabulator writes a returned string as HTML.
  if (value && value.length > TOOLTIP_MIN_CHARS) {
    const pop = document.createElement("div");
    pop.textContent = value;
    return pop;
  }
  // Empty string = no tooltip; returning the boolean false surfaced a stray "false".
  return "";
}
