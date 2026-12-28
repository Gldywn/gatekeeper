import "./schema.css";
import { escapeName } from "../../ui/src/html";
import {
  alertTriangleIcon,
  chevronDown,
  chevronRight,
  maximizeIcon,
  schemaIcon,
  tableIcon,
} from "../../ui/src/icons";
import { paneEmptyHtml } from "../../ui/src/render/inbox";
import { graph, layout, type Table } from "./diagram";
import { glyph } from "./models";
import { catalogReader, quote, search } from "./permissions";
import type { Profile } from "./profile";
import { vignette } from "./queue";
import { revealTogether } from "./readiness";

const read = catalogReader<Table[]>("schema");
const focus = (el: HTMLElement) => el.focus({ preventScroll: true });

export function viewer(panel: HTMLElement, profile: Profile) {
  let request: AbortController | undefined;
  let previous = "";
  let map: ReturnType<typeof mount> | undefined;
  function hide() {
    request?.abort();
  }
  function destroy() {
    hide();
    map?.disconnect();
    map = undefined;
    previous = "";
    panel.classList.remove("folded");
    panel.replaceChildren();
  }
  function open(attempt: string | null | undefined) {
    hide();
    request = new AbortController();
    const { signal } = request;
    void revealTogether(panel, async () => {
      const rows =
        attempt === undefined
          ? null
          : await read(profile, panel, { attempt, editId: profile.editId }, signal);
      return () => {
        if (signal.aborted || panel.hidden) return;
        const key = JSON.stringify(rows);
        if (map && key === previous) return;
        destroy();
        if (rows?.length) {
          previous = key;
          map = mount(panel, rows);
        } else {
          panel.innerHTML = `<div class="pane-empty-host">${paneEmptyHtml(vignette(schemaIcon), rows ? "No visible tables" : "The schema did not load.")}</div>`;
          if (!rows && attempt !== undefined) {
            const retry = document.createElement("button");
            retry.className = "plain";
            retry.textContent = "Retry";
            retry.onclick = () => open(attempt);
            panel.querySelector(".pane-empty")!.append(retry);
          }
        }
      };
    });
  }
  return { open, hide, destroy, escape: () => map?.escape() ?? false };
}

const traceIcon = glyph(
  "M7.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0H16a3 3 0 0 1 0 6H8a3 3 0 0 0 0 6h8.5a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0",
);
const treeIcon = glyph("M3 4H21V20H3ZM9 4V20M14 9l3 3-3 3");
const chooseTable = "Choose another table";
const panelIcon =
  '<svg aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.85"><rect x="2.75" y="3.75" width="18.5" height="16.5" rx="2.5" fill="none"/><path fill="currentColor" fill-opacity=".72" stroke-linejoin="round"/></svg>';
const tool = (id: string, title: string, icon: string) =>
  `<button id="${id}" title="${title}" aria-label="${title}">${icon}</button>`;
const count = (n: number, name: string) => `<strong>${n}</strong> ${name}${n === 1 ? "" : "s"}`;
const name = (value: string) => escapeName(quote(value));

function mount(panel: HTMLElement, tables: Table[]) {
  const g = graph(tables);
  const partial = tables.some((t) => t.partial);
  panel.innerHTML = `<section class="pane schema-tree" id="schemaTree" aria-label="Tables">
    ${search("Search tables or columns")}
    <div class="branches"></div>
  </section>
  <section class="pane diagram" aria-label="Relationship map">
    <div class="map-tools">
      ${tool("showTables", "Show tables", `${treeIcon}Tables`)}
      <span class="map-count">${count(tables.length, "table")}</span>
      <span class="map-count">${count(g.links.length, "relationship")}</span>
      <div class="zoom">
        ${tool("zoomOut", "Zoom out", glyph("M5 12H19"))}
        ${tool("zoomReset", "Reset zoom", "100%")}
        ${tool("zoomIn", "Zoom in", glyph("M5 12H19M12 5V19"))}
        ${tool("zoomFit", "Fit to view", maximizeIcon)}
      </div>
      <button id="tracePath"></button>
    </div>
    ${partial ? `<div class="missing" role="status">${alertTriangleIcon}Some columns or relationships may be missing.</div>` : ""}
    <div class="map-view" role="group" aria-label="Relationship map" tabindex="0"><div class="map-world"></div></div>
    <div class="map-line"><span role="status"></span><button id="mapDetails" aria-controls="mapInfo">${panelIcon}Details</button></div>
    <div id="mapInfo" class="map-info" hidden></div>
  </section>
  ${tool("hideTables", "Hide tables", "")}`;
  const find = <T extends HTMLElement = HTMLElement>(s: string) => panel.querySelector<T>(s)!;
  const diagram = find(".diagram"),
    view = find(".map-view"),
    world = find(".map-world"),
    info = find(".map-info"),
    details = find("#mapDetails");
  function expand(open: boolean) {
    details.ariaExpanded = String(open);
    info.hidden = !open;
    details
      .querySelector("path")!
      .setAttribute(
        "d",
        open ? "M3 11.5h18v6a2.5 2.5 0 0 1-2.5 2.5H5.5A2.5 2.5 0 0 1 3 17.5z" : "M3 15.5h18",
      );
  }
  details.onclick = () => expand(info.hidden);

  const tree = find(".schema-tree"),
    nodes = find(".branches"),
    input = find<HTMLInputElement>("input");
  const show = find("#showTables"),
    hide = find("#hideTables"),
    trace = find("#tracePath"),
    reset = find("#zoomReset");
  input.autocomplete = "off";
  input.spellcheck = false;
  for (const button of [show, hide]) {
    button.setAttribute("aria-controls", tree.id);
    button.classList.add("handle");
  }
  hide.ariaExpanded = "true";
  show.ariaExpanded = "false";
  let selected = g.hub,
    column: number | undefined,
    route: number[] = [],
    tracing = false,
    unlinked = false;
  const open = new Set([selected]),
    closed = new Set<string>(),
    foldedMatches = new Set<number>();
  const full = (i: number, j?: number) => {
    const t = tables[i];
    return [t.schema, t.table, ...(j === undefined ? [] : [t.columns[j][0]])].map(name).join(".");
  };
  function focusCell(root: HTMLElement, table: string | number, col?: string | number) {
    const selector = `[data-table="${table}"]${col === undefined ? ":not([data-col])" : `[data-col="${col}"]`}`;
    const target = root.querySelector<HTMLElement>(selector) ?? view;
    focus(target);
    if (root === nodes) target.scrollIntoView({ block: "nearest" });
  }
  const short = (i: number) =>
    tables.some((t, k) => k !== i && t.table === tables[i].table) ? full(i) : name(tables[i].table);
  const pk = (i: number, j: number) => tables[i].primaryKey.includes(j);
  const fk = (i: number, j: number) =>
    tables[i].foreignKeys.some((k) => k.pairs.some(([a]) => a === j));
  const data = (i: number, j?: number) =>
    `data-table="${i}"${j === undefined ? "" : ` data-col="${j}"`}`;
  function fieldButton(i: number, j: number, tone?: string) {
    const [c, ty] = tables[i].columns[j];
    const type = escapeName(ty ?? "Unavailable");
    const keys = `<span class="keys">${pk(i, j) ? "<b>PK</b>" : ""}${fk(i, j) ? '<b class="fk">FK</b>' : ""}</span>`;
    const label = `<span>${name(c)}</span>`;
    const leaf = tone === undefined;
    return `<button class="${leaf ? "leaf" : `map-column ${tone}`}" ${data(i, j)} aria-pressed="${selected === i && column === j}" title="${full(i, j)} · ${type}">${leaf ? label + keys : `${keys}${label}<small>${type}</small>`}</button>`;
  }
  let compact = false,
    folded = false,
    overview = false;
  let pending: Element | null = null;
  function revealSelection() {
    if (folded) return;
    pending?.scrollIntoView({ block: "nearest" });
    pending = null;
  }
  function drawer(close: boolean) {
    const opening = document.activeElement === show;
    folded = close;
    panel.classList.toggle("folded", folded);
    revealSelection();
    diagram.inert = compact && !folded;
    if (diagram.inert) expand(false);
    if (!folded && opening) focus(hide);
  }
  function toggle() {
    drawer(!folded);
    focus(folded ? show : input);
  }
  show.onclick = hide.onclick = toggle;
  const namespaces = new Map<string, number[]>();
  tables.forEach((t, i) => {
    if (!namespaces.has(t.schema)) namespaces.set(t.schema, []);
    namespaces.get(t.schema)!.push(i);
  });
  const needle = () => input.value.trim().toLowerCase();
  const matches = (t: Table, q: string, c?: string) =>
    `${t.schema}.${t.table}${c === undefined ? "" : `.${c}`}`.toLowerCase().includes(q);
  let skipped = 0;
  function branches(reveal = false) {
    const q = needle(),
      scroll = nodes.scrollTop,
      before = nodes.childElementCount;
    nodes.replaceChildren();
    function* rows() {
      for (const [namespace, items] of namespaces) {
        const ids = items.filter((i) => {
          const t = tables[i];
          return matches(t, q) || t.columns.some(([c]) => matches(t, q, c));
        });
        if (!ids.length) continue;
        const expanded = !closed.has(namespace);
        yield `<button class="namespace" data-group="${items[0]}" aria-expanded="${expanded}">${expanded ? chevronDown : chevronRight}<span>${name(namespace)}</span><small>${ids.length}</small></button>`;
        if (!expanded) continue;
        for (const i of ids) {
          const t = tables[i],
            match = !matches(t, q);
          const expanded = match ? !foldedMatches.has(i) : open.has(i);
          yield `<div class="branch"><button data-expand="${i}" aria-label="${expanded ? "Collapse" : "Expand"} columns · ${full(i)}" aria-expanded="${expanded}">${expanded ? chevronDown : chevronRight}</button>
            <button ${data(i)} aria-current="${selected === i}" title="${full(i)}">${tableIcon}<span>${name(t.table)}</span>${t.partial ? alertTriangleIcon : ""}</button></div>`;
          if (expanded)
            for (const [j, [c]] of t.columns.entries())
              if (!match || matches(t, q, c)) yield fieldButton(i, j);
        }
      }
    }
    const iter = rows();
    const pages: string[] = [];
    const target = `aria-${column === undefined ? "current" : "pressed"}="true"`;
    function append() {
      const lines = [];
      while (lines.length < 100) {
        const row = iter.next();
        if (row.done) break;
        lines.push(row.value);
      }
      const html = lines.join("");
      const full = lines.length === 100;
      if (
        full &&
        !nodes.childElementCount &&
        (reveal && !q ? !html.includes(target) : pages.length < skipped)
      ) {
        pages.push(html);
        return true;
      }
      nodes.insertAdjacentHTML("beforeend", html);
      return full && nodes.childElementCount < before && (!reveal || !!q);
    }
    while (append()) {
      /* Keep the same page while folding branches around the selection. */
    }
    const prepend = () => nodes.insertAdjacentHTML("afterbegin", pages.pop()!);
    if (reveal && pages.length) prepend();
    skipped = pages.length;
    if (!nodes.childElementCount) nodes.textContent = "No matching tables or columns";
    nodes.onscroll = () => {
      if (pages.length && nodes.scrollTop < 80) {
        const h = nodes.scrollHeight;
        prepend();
        skipped = pages.length;
        nodes.scrollTop += nodes.scrollHeight - h;
      }
      if (nodes.scrollTop + nodes.clientHeight >= nodes.scrollHeight - 80) append();
    };
    nodes.scrollTop = scroll;
    if (reveal || pending) pending = nodes.querySelector(`[${target}]`);
    revealSelection();
  }
  input.oninput = () => {
    closed.clear();
    foldedMatches.clear();
    skipped = 0;
    nodes.replaceChildren();
    nodes.scrollTop = 0;
    branches();
  };
  input.onkeydown = (e) => {
    if (e.key === "Escape") e.preventDefault();
    if ((e.key !== "Enter" && e.key !== "ArrowDown") || e.isComposing) return;
    e.preventDefault();
    const first = find(".branch [data-table]");
    if (!first) return;
    const target = matches(tables[Number(first.dataset.table)], needle())
      ? first
      : first.parentElement!.nextElementSibling;
    if (!(target instanceof HTMLElement) || !target.matches("[data-table]")) return;
    if (e.key === "Enter") target.click();
    else target.focus();
  };

  let map: ReturnType<typeof layout>;
  let scale = 1,
    x = 0,
    y = 0,
    fit = false;
  function position() {
    x = Math.max(55 - map.width * scale, Math.min(view.clientWidth - 55, x));
    y = Math.max(55 - map.height * scale, Math.min(view.clientHeight - 55, y));
    world.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px) scale(${scale})`;
    reset.textContent = `${Math.round(scale * 100)}%`;
  }
  function center(mode: "fit" | "reset" | "auto" = "auto") {
    const w = view.clientWidth,
      h = view.clientHeight;
    fit = mode === "fit";
    const room = Math.min(w / map.width, h / map.height);
    if (fit) scale = Math.min(1.6, room);
    else if (mode === "reset") scale = 1;
    else if (scale <= 1) scale = Math.min(1, Math.max(0.8, room));
    const box = map.items.find((c) => c.i === selected)!;
    x = w / 2 - (fit || map.width * scale <= w ? map.width / 2 : box.x + box.width / 2) * scale;
    const row =
      column === undefined
        ? Math.min(box.height / 2, h / 2 / scale - 12)
        : 52 + 26 * box.rows.indexOf(column);
    y =
      fit || map.height * scale <= h
        ? (h - map.height * scale) / 2
        : route.length && map.slim
          ? 0
          : h / 2 - (box.y + row) * scale;
    position();
  }
  function zoom(next: number, cx = view.clientWidth / 2, cy = view.clientHeight / 2) {
    fit = false;
    const value = Math.min(2.2, Math.max(Math.min(scale, 0.2), next));
    x = cx - ((cx - x) * value) / scale;
    y = cy - ((cy - y) * value) / scale;
    scale = value;
    position();
  }
  const slim = () => view.clientWidth < 555 && !overview;
  let inspection = "";
  function draw() {
    const t = tables[selected];
    map = layout(g, selected, slim(), route, column);
    if (tables.length > 9)
      find(".map-count").innerHTML = `${map.items.length} of ${count(tables.length, "table")}`;
    const marks = new Map<number, Map<number, string>>();
    const wires: string[] = [],
      lit: string[] = [];
    function mark(i: number, j: number, tone: string) {
      if (!marks.has(i)) marks.set(i, new Map());
      marks.get(i)!.set(j, tone);
    }
    for (const l of map.links)
      for (const [a, b] of l.pairs) {
        const out = l.source === selected && (column === undefined || a === column);
        const incoming = l.target === selected && (column === undefined || b === column);
        const tone = route.length
          ? map.onPath(l)
            ? "out"
            : ""
          : out
            ? "out"
            : incoming
              ? "in"
              : "";
        if (tone) {
          mark(l.source, a, tone);
          mark(l.target, b, tone);
        }
        const { x, y, d } = map.wire(l, a, b);
        const line = `<g class="${tone}"><path d="${d}"/><circle cx="${x}" cy="${y}" r="2.4" fill="currentColor"/></g>`;
        (tone ? lit : wires).push(line);
      }
    world.innerHTML =
      map.items
        .map(({ i, rows }) => {
          const t = tables[i];
          const hot = route.length ? map.index.has(i) : i === selected;
          return `<article class="map-table ${hot ? "hot" : marks.has(i) ? "near" : ""}">
        <button class="map-title" ${data(i)} aria-pressed="${i === selected}" title="${full(i)}">${tableIcon}<span><small>${name(t.schema)}.</small>${name(t.table)}</span></button>
        ${rows.map((j) => fieldButton(i, j, marks.get(i)?.get(j) ?? "")).join("")}
        ${t.partial ? `<div class="partial-row">${alertTriangleIcon}Partial</div>` : ""}
      </article>`;
        })
        .join("") +
      `<svg class="wires" width="${map.width}" height="${map.height}" aria-hidden="true">${wires.join("")}${lit.join("")}</svg>`;
    map.items.forEach((c, n) => {
      const el = world.children[n] as HTMLElement;
      el.style.width = `${c.width}px`;
      el.style.left = `${c.x}px`;
      el.style.top = `${c.y}px`;
      el.classList.toggle("small", c.width < 180);
    });
    const next = [selected, column, tracing, unlinked, ...route].join();
    if (inspection === next) return;
    inspection = next;
    expand(false);
    info.scrollTop = 0;
    const col = column,
      field = col === undefined ? null : t.columns[col];
    let selectedName = field ? name(field[0]) : short(selected);
    const lines: (() => string)[] = [];
    let summary = "";
    const qualified = (i: number, j?: number) => full(i, j).replace(/[._]/g, "$&<wbr>");
    let text = qualified(selected, col);
    if (tracing) summary = (unlinked ? "No visible path. " : "") + chooseTable;
    else if (route.length) {
      summary = `${traceIcon}${route.length} tables <b>${selectedName}</b> to <b>${short(route.at(-1)!)}</b>`;
      selectedName = text = "";
      for (const [k, i] of route.entries())
        lines.push(
          () =>
            `<button class="step" ${data(i)}><small>${!k ? "Start" : k === route.length - 1 ? "End" : `Step ${k + 1}`}</small>${tableIcon}<bdi>${qualified(i)}</bdi></button>`,
        );
    } else {
      const position = (i: number, n: number) => (n > 1 ? `${i + 1} of ${n}` : "");
      const primary =
        col !== undefined && pk(selected, col)
          ? `Primary key ${position(t.primaryKey.indexOf(col), t.primaryKey.length)}`
          : "";
      const type = field
        ? escapeName(field[1] ?? "Unavailable")
        : count(t.columns.length, "column");
      const partial = t.partial ? "Partial" : "";
      let foreign = "";
      for (const side of [0, 1] as const) {
        const direction = side ? "in" : "out";
        const label = side ? "↙ Referenced by" : "↗ References";
        const start = lines.length;
        const totals: Record<number, number> = {};
        let n = 0;
        let target = "",
          composite = false;
        for (const { source, target: to, pairs } of g.related[selected]) {
          if ((side ? to : source) !== selected) continue;
          const k = pairs.findIndex((pair) => pair[side] === col);
          if (col !== undefined && k < 0) continue;
          const i = side ? source : to;
          n++;
          if (col === undefined) {
            totals[i] = (totals[i] ?? 0) + 1;
            if (totals[i] > 1) continue;
          }
          const j = col === undefined ? undefined : pairs[k][1 - side];
          const order = col === undefined ? "" : position(k, pairs.length);
          composite ||= !!order;
          if (n === 1)
            target =
              short(i) +
              (j === undefined || tables[i].columns[j][0] === field?.[0]
                ? ""
                : `.${name(tables[i].columns[j][0])}`);
          lines.push(() => {
            const total = totals[i];
            const note = total > 1 ? `${total} foreign keys` : order;
            return `<button ${data(i, j)} class="${direction}"><bdi>${qualified(i, j)}</bdi>${note ? `<small>${note}</small>` : ""}</button>`;
          });
        }
        if (!n) continue;
        if (!side && field) foreign = "Foreign key";
        const title = `${label} (${n})`;
        summary += `<span class="${direction}">${n === 1 ? `${label} ${target}` : title}</span>`;
        lines.splice(
          start,
          0,
          () =>
            `<div class="${direction}">${title}${composite ? "<small>Key position</small>" : ""}</div>`,
        );
      }
      summary ||= `<span>${primary || type}</span>`;
      text = `${field ? "Column" : "Table"} <b>${text}</b><br><code>${type}</code> ${primary} &ensp; ${foreign} ${partial}`;
      if (partial) summary = `Partial ${summary}`;
    }
    function more() {
      const rows = lines.splice(0, Math.ceil(innerHeight / 20));
      if (!lines.length) info.onscroll = null;
      return rows.map((render) => render()).join("");
    }
    info.onscroll = () => {
      if (info.scrollTop + info.clientHeight >= info.scrollHeight - 60)
        info.insertAdjacentHTML("beforeend", more());
    };
    find(".map-line span").innerHTML =
      `${unlinked || !selectedName ? "" : `<b>${selectedName}</b>`}${summary}`;
    info.innerHTML = text + more();
    trace.innerHTML = traceIcon + (tracing ? "Cancel" : route.length ? "Clear path" : "Trace path");
    trace.ariaPressed = String(tracing || !!route.length);
    trace.title = tracing ? chooseTable : trace.textContent!;
  }
  function escapeMap() {
    if (!info.hidden) {
      expand(false);
      focus(details);
    } else if (compact && !folded) toggle();
    else if (document.activeElement === input && input.value) {
      input.value = "";
      input.dispatchEvent(new Event("input"));
    } else {
      const reset = !!route.length || overview;
      overview = false;
      column = undefined;
      route = [];
      tracing = unlinked = false;
      branches();
      draw();
      if (reset) center("reset");
      focus(view);
    }
    return true;
  }
  function select(button: HTMLElement, keyboard: boolean) {
    const i = Number(button.dataset.table),
      fromTree = tree.contains(button);
    if (tracing) {
      if (i === selected) return;
      route = g.path(selected, i);
      tracing = unlinked = !route.length;
    } else {
      route = [];
      selected = i;
      column = button.dataset.col === undefined ? undefined : Number(button.dataset.col);
    }
    if (!fromTree) input.value = "";
    open.add(selected);
    closed.delete(tables[selected].schema);
    foldedMatches.delete(selected);
    if (compact) drawer(true);
    overview = false;
    const fromMap = world.contains(button);
    branches(!fromTree);
    draw();
    const tall = route.length && map.slim && map.height > view.clientHeight;
    if (route.length) center(slim() || tall ? "reset" : "fit");
    else if (!fromMap || slim() || fit || tables.length > 9) center(fit ? "reset" : "auto");
    if (keyboard)
      focusCell(
        fromTree && !folded ? nodes : world,
        fromTree && folded && tall ? selected : i,
        column,
      );
  }
  function click(e: MouseEvent) {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    const { table, expand, group } = b.dataset;
    if (table !== undefined) select(b, !e.detail);
    else if (expand !== undefined || group !== undefined) {
      const i = Number(expand ?? group);
      const t = tables[i];
      if (group !== undefined) {
        if (!closed.delete(t.schema)) closed.add(t.schema);
      } else {
        const set = matches(t, needle()) ? open : foldedMatches;
        if (!set.delete(i)) set.add(i);
      }
      branches();
      if (!e.detail) find(`[data-${group !== undefined ? "group" : "expand"}="${i}"]`).focus();
    }
  }
  nodes.onclick = info.onclick = world.onclick = click;
  trace.onclick = () => {
    input.value = "";
    closed.clear();
    foldedMatches.clear();
    tracing = !tracing && !route.length;
    unlinked = overview = false;
    route = [];
    column = undefined;
    branches(true);
    draw();
    center("reset");
    if (tracing && compact && folded) toggle();
  };
  find("#zoomIn").onclick = () => zoom(scale + 0.15);
  find("#zoomOut").onclick = () => zoom(scale - 0.15);
  function frame(all: boolean) {
    overview = all;
    draw();
    center(all ? "fit" : "reset");
  }
  reset.onclick = () => frame(false);
  find("#zoomFit").onclick = () => frame(true);
  view.onwheel = (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const rect = view.getBoundingClientRect();
      zoom(scale * Math.exp(-e.deltaY * 0.012), e.clientX - rect.left, e.clientY - rect.top);
    } else {
      x -= e.shiftKey ? e.deltaY : e.deltaX;
      if (!e.shiftKey) y -= e.deltaY;
      fit = false;
      position();
    }
  };
  view.onpointerdown = (e) => {
    if (e.button || !e.isPrimary) return;
    const startX = x,
      startY = y;
    view.onpointermove = (m) => {
      if (!m.buttons || m.pointerId !== e.pointerId) return;
      const dx = m.clientX - e.clientX,
        dy = m.clientY - e.clientY;
      if (!view.hasPointerCapture(e.pointerId) && Math.hypot(dx, dy) < 4) return;
      view.setPointerCapture(e.pointerId);
      view.classList.add("panning");
      x = startX + dx;
      y = startY + dy;
      fit = false;
      position();
    };
  };
  view.onpointerup =
    view.onpointercancel =
    view.onlostpointercapture =
      () => {
        view.onpointermove = null;
        view.classList.remove("panning");
      };
  view.onkeydown = (e) => {
    if (e.key === "+" || e.key === "=") zoom(scale + 0.15);
    else if (e.key === "-") zoom(scale - 0.15);
    else if (e.key === "0") reset.click();
    else if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      x += e.key === "ArrowLeft" ? 36 : e.key === "ArrowRight" ? -36 : 0;
      y += e.key === "ArrowUp" ? 36 : e.key === "ArrowDown" ? -36 : 0;
      fit = false;
      position();
    }
  };
  view.addEventListener("focusin", (e) => {
    expand(false);
    if (!(e.target instanceof HTMLButtonElement) || !e.target.matches(":focus-visible")) return;
    view.scrollLeft = view.scrollTop = 0;
    const r = e.target.getBoundingClientRect(),
      box = view.getBoundingClientRect();
    if (r.left < box.left || r.right > box.right || r.top < box.top || r.bottom > box.bottom) {
      x += box.x + box.width / 2 - r.x - r.width / 2;
      y += box.y + box.height / 2 - r.y - r.height / 2;
      position();
    }
  });
  let width = 0,
    height = 0;
  function resize() {
    if (!panel.clientWidth || !view.clientHeight) return;
    const next = panel.clientWidth <= 784;
    if (next !== compact) {
      compact = next;
      show.classList.toggle("handle", !compact);
      drawer(compact && !tree.contains(document.activeElement) && document.activeElement !== hide);
    }
    const sameWidth = width === view.clientWidth;
    if (sameWidth && height === view.clientHeight) return;
    width = view.clientWidth;
    height = view.clientHeight;
    if (sameWidth && !fit) {
      position();
      return;
    }
    const active = document.activeElement as HTMLElement;
    const cell = world.contains(active) && active.dataset;
    draw();
    center(fit ? "fit" : "auto");
    if (cell) focusCell(world, cell.table!, cell.col);
  }
  const observer = new ResizeObserver(resize);
  observer.observe(panel);
  observer.observe(view);
  resize();
  branches(true);
  return { escape: escapeMap, disconnect: () => observer.disconnect() };
}
