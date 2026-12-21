import { escapeHtml, formatCount } from "../../ui/src/html";
import {
  checkIcon,
  chevronLeft,
  chevronRight,
  copyIcon,
  xCircleIcon,
  xIcon,
} from "../../ui/src/icons";

export type Result = {
  fields: { name: string; typeOid: number }[];
  rows: (string | null)[][];
  truncated: boolean;
  rowCount: number | null;
  affectedRows?: number;
};

export function positional(data: Result) {
  return {
    fields: data.fields.map((_, i) => ({ name: `c${i}` })),
    rows: data.rows.map((cells) => Object.fromEntries(cells.map((cell, i) => [`c${i}`, cell]))),
    truncated: data.truncated,
    rowCount: data.rowCount,
    ...(data.affectedRows != null && { affectedRows: data.affectedRows }),
  };
}

export function rowTarget<T>(order: T[], current: T, step: number, size: number) {
  const position = order.indexOf(current);
  if (position < 0) return;
  const index = position + step;
  if (index < 0 || index >= order.length) return;
  return { row: order[index], page: Math.floor(index / size) + 1 };
}

export function rowFields(
  fields: (Result["fields"][number] & { unnamed?: boolean })[],
  keys: string[],
  row: Record<string, unknown>,
) {
  return keys.map((key) => {
    const field = fields[Number(key.slice(1))];
    const value = row[key] as string | null;
    const label = value === null ? "NULL" : value === "" ? "Empty string" : undefined;
    return { ...field, key, value, label };
  });
}

// PostgreSQL json and jsonb. Validate with the parser but indent the original tokens:
// reserializing the parsed value loses repeated keys, key order and numeric precision.
export function prettyJson(text: string, typeOid: number) {
  if (typeOid !== 114 && typeOid !== 3802) return;
  try {
    JSON.parse(text);
  } catch {
    return;
  }
  let html = "";
  let depth = 0;
  let previous = "";
  let tokens = 0;
  const token = /"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*(:)?)|[{}[\],:]|[^\s{}[\],:"]+/g;
  for (const [part, colon] of text.matchAll(token)) {
    // Bound markup and indentation for dense arrays and deeply nested values.
    if (++tokens > 10000 || depth > 64) return;
    const closing = part === "]" || part === "}";
    const afterOpen = previous === "[" || previous === "{";
    if (closing) depth--;
    if ((closing && !afterOpen) || (afterOpen && !closing) || previous === ",")
      html += `\n${"  ".repeat(depth)}`;
    if (part === "{" || part === "[") depth++;
    if (part === ":") html += ": ";
    else if (part[0] === '"')
      html += `<span class="${colon ? "key" : "string"}">${escapeHtml(part)}</span>`;
    else if (/^[\d\-tfn]/.test(part)) html += `<span class="literal">${escapeHtml(part)}</span>`;
    else html += escapeHtml(part);
    previous = part;
  }
  return html;
}

export function rowReader(
  total: number,
  notice: Element | null,
  move: (step: number) => void,
  close: () => void,
) {
  const panel = document.createElement("section");
  panel.className = "row-reader";
  panel.setAttribute("aria-labelledby", "row-number");
  panel.innerHTML =
    '<div class="panel-head"><span class="panel-head-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="2.5" y="3" width="19" height="18" rx="3"/><path d="M3 9h18M3 15h18"/><path d="M3 12h18" stroke-width="5" opacity=".34"/></svg></span>' +
    '<span class="panel-title" id="row-number" aria-live="polite"></span>' +
    '<div class="row-step"><button type="button" aria-label="Previous row" title="Previous row">' +
    chevronLeft +
    "</button>" +
    '<button type="button" aria-label="Next row" title="Next row">' +
    chevronRight +
    "</button></div>" +
    '<button type="button" class="detail-close" aria-label="Close" title="Close">' +
    xIcon +
    "</button></div>" +
    '<div class="row-values gk-grid" tabindex="0" role="region" aria-labelledby="row-number"><dl></dl></div>';
  if (notice) panel.querySelector(".panel-head")!.after(notice.cloneNode(true));
  const [prev, next, exit] = panel.querySelectorAll("button");
  const values = panel.querySelector<HTMLElement>(".row-values")!;
  const list = panel.querySelector("dl")!;
  prev.onclick = () => move(-1);
  next.onclick = () => move(1);
  exit.onclick = close;
  panel.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    move(event.key === "ArrowLeft" ? -1 : 1);
  };
  function render(index: number, fields: ReturnType<typeof rowFields>, target?: string) {
    panel.querySelector(".panel-title")!.innerHTML =
      `Row ${formatCount(index + 1)} <small>of ${formatCount(total)}</small>`;
    prev.disabled = index === 0;
    next.disabled = index === total - 1;
    list.replaceChildren();
    for (const { key, name, typeOid, value, label, unnamed } of fields) {
      const line = document.createElement("div");
      const term = document.createElement("dt");
      term.textContent = name;
      if (unnamed) term.className = "unnamed";
      term.id = `row-${key}`;
      const content = document.createElement("dd");
      line.append(term, content);
      if (label) {
        const chip = document.createElement("span");
        chip.className = "gk-null";
        chip.textContent = label;
        content.append(chip);
      } else if (value !== null) {
        const json = prettyJson(value, typeOid);
        if (json) content.innerHTML = `<pre>${json}</pre>`;
        else content.textContent = value;
      }
      if (value !== null) {
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "plain";
        copy.title = "Copy value";
        copy.setAttribute("aria-label", copy.title);
        copy.setAttribute("aria-describedby", term.id);
        copy.innerHTML = copyIcon;
        copy.onclick = async () => {
          if (copy.hasAttribute("aria-busy")) return;
          copy.setAttribute("aria-busy", "true");
          try {
            await window.__TAURI__.core.invoke("shell", { action: "copy", data: value });
            copy.innerHTML = checkIcon;
            copy.classList.add("good");
          } catch {
            copy.innerHTML = xCircleIcon;
            copy.classList.add("risk");
          }
          window.setTimeout(() => {
            copy.removeAttribute("aria-busy");
            copy.className = "plain";
            copy.innerHTML = copyIcon;
          }, 1200);
        };
        line.append(copy);
      }
      list.append(line);
    }
    values.scrollTop = 0;
    const line = target && list.querySelector(`#row-${target}`)?.parentElement;
    if (line && line.getBoundingClientRect().bottom > values.getBoundingClientRect().bottom)
      values.scrollTop = line.getBoundingClientRect().top - values.getBoundingClientRect().top;
  }
  return { panel, values, render };
}
