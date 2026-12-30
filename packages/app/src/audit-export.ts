import { dayKey, escapeHtml, formatCount } from "../../ui/src/html";
import { chevronDown, xCircleIcon } from "../../ui/src/icons";
import { dayCount, dayTitleHtml } from "../../ui/src/render/activity";
import { heading } from "./appearance";
import type { Profile } from "./profile";
import { showSheet } from "./sheet";

const periods = {
  today: "Today",
  last7: "Last 7 days",
  month: "This month",
  all: "Everything",
  pick: "Choose days",
};
type Period = keyof typeof periods;
const formats = { md: "Markdown", csv: "CSV", json: "JSON" };
type Day = { ts: number; queries: number; sessions: number };

export function periodBounds(now: Date) {
  const y = now.getFullYear(),
    m = now.getMonth(),
    d = now.getDate();
  return {
    today: +new Date(y, m, d),
    last7: +new Date(y, m, d - 6),
    month: +new Date(y, m, 1),
    end: +new Date(y, m, d + 1),
  };
}

// The latest decision at open is the upper bound even if another query settles
// during the save panel. A calendar day can have 23 or 25 hours.
export function rangesFor(days: Day[]) {
  const ranges: [number, number][] = [];
  for (const { ts } of [...days].reverse()) {
    const { today, end } = periodBounds(new Date(ts));
    const previous = ranges.at(-1);
    if (previous?.[1] === today) previous[1] = end;
    else ranges.push([today, end]);
  }
  if (days.length) ranges[ranges.length - 1][1] = days[0].ts + 1;
  return ranges;
}

export function exportStem(
  connection: string,
  days: Day[],
  profile?: Pick<Profile, "tag" | "readOnly" | "database">,
) {
  const slug = (text = "") =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const label = slug(connection).slice(0, 60) || "connection";
  const database = slug(profile?.database);
  const tag = slug(profile?.tag?.name);
  const suffix = (tag ? `-${tag}` : "") + (profile?.readOnly ? "-read-only" : "");
  const first = dayKey(days.at(-1)!.ts),
    last = dayKey(days[0].ts);
  const prefix = "gatekeeper-audit-trail-";
  const end = `${suffix}-${first === last ? first : `${first}_${last}`}`;
  // The host accepts a stem of at most 120 ASCII bytes.
  const room = 120 - prefix.length - end.length;
  const detail =
    database && database !== label ? `-${database.slice(0, Math.max(0, room - 12))}` : "";
  return prefix + label.slice(0, room - detail.length) + detail + end;
}

const shortDate = (ts: number) =>
  new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
function span(first: number, last: number) {
  return `${shortDate(first)} to ${shortDate(last)}`;
}

export function scopeLine(queries: number, days: number, sessions: number) {
  return `<b>${formatCount(queries)}</b> ${queries === 1 ? "query" : "queries"} over <b>${formatCount(days)}</b> ${days === 1 ? "day" : "days"}, from <b>${formatCount(sessions)}</b> ${sessions === 1 ? "session" : "sessions"}.`;
}

export function exportDialog(now: Date) {
  const b = periodBounds(now);
  const dates: Record<Period, string> = {
    today: `${now.toLocaleDateString(undefined, { weekday: "short" })}, ${shortDate(b.today)}`,
    last7: span(b.last7, b.today),
    month: span(b.month, b.today),
    all: "",
    pick: "",
  };
  return `${heading("Export the Audit Trail")}
    <fieldset class="flowbody">
      <section><h2 id="period">Period</h2>
        <div class="bunch" role="radiogroup" aria-labelledby="period">
        ${Object.entries(periods)
          .map(
            ([key, title]) =>
              `<label class="ex-opt"><input class="ex-radio" type="radio" name="period" value="${key}" ${key === "last7" ? "checked autofocus" : ""}><span class="ex-name">${title}</span><span class="ex-when" data-when="${key}">${escapeHtml(dates[key as Period])}</span></label>`,
          )
          .join("")}
        </div>
        <div class="ex-days" hidden></div>
      </section>
      <section><h2 id="format">Format</h2>
        <div class="issue-types" role="radiogroup" aria-labelledby="format">
          ${Object.entries(formats)
            .map(
              ([key, title]) =>
                `<label><input type="radio" name="format" value="${key}" ${key === "md" ? "checked" : ""}>${title}<span class="ex-ext">.${key}</span></label>`,
            )
            .join("")}
        </div>
        <p>Each query with its SQL, intent, session and outcome. Result rows are never included.</p>
      </section>
    </fieldset>
    <div class="issue-actions">
      <div role="alert" hidden class="error">${xCircleIcon}The file could not be saved.</div>
      <div id="scope" class="ex-scope" role="status"></div>
      <button class="plain cancel">Cancel</button><button class="btn" aria-describedby="scope" disabled>Export</button>
    </div>`;
}

function dayPicker(well: HTMLElement, days: Day[], changed: () => void) {
  const months = new Map<string, Day[]>();
  for (const day of days) {
    const key = dayKey(day.ts).slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key)!.push(day);
  }
  let anchor: Day | undefined;
  const picked = new Set<Day>();
  const refresh: (() => void)[] = [];
  function update() {
    for (const paint of refresh) paint();
    changed();
  }
  for (const [key, group] of months) {
    const label = escapeHtml(
      new Date(group[0].ts).toLocaleDateString(undefined, { month: "long", year: "numeric" }),
    );
    const queries = group.reduce((sum, d) => sum + d.queries, 0);
    const section = document.createElement("section");
    const open = key === dayKey(days[0].ts).slice(0, 7);
    section.innerHTML = `<div class="ex-month">
      <input class="ex-check" type="checkbox" aria-label="${label}">
      <button class="ex-month-toggle" aria-expanded="${open}" aria-controls="month-${key}">${label}
        <span class="act-day-count">${formatCount(queries)} ${queries === 1 ? "query" : "queries"}</span><span class="act-day-chev">${chevronDown}</span>
      </button>${open ? '<button class="act-retry">Clear</button>' : ""}</div>
      <div class="ex-month-body" id="month-${key}"${open ? "" : " hidden"}></div>`;
    const month = section.querySelector("input")!;
    const toggle = section.querySelector("button")!;
    if (open)
      section.querySelector<HTMLButtonElement>(".act-retry")!.onclick = () => {
        picked.clear();
        anchor = undefined;
        update();
      };
    const body = section.querySelector<HTMLElement>(".ex-month-body")!;
    const sync = () => {
      const n = group.filter((d) => picked.has(d)).length;
      month.checked = n === group.length;
      month.indeterminate = n > 0 && n < group.length;
      if (body.hidden) return;
      if (!body.childElementCount) {
        body.innerHTML = group
          .map(
            (
              d,
            ) => `<label class="ex-day"><input class="ex-check" type="checkbox"><span class="act-day-tile">${new Date(d.ts).getDate()}</span>
          <span class="act-day-text"><span class="act-day-label">${dayTitleHtml(d.ts)}</span>
          <span class="act-day-count">${dayCount(d.queries, d.sessions)}</span></span></label>`,
          )
          .join("");
        body.querySelectorAll("input").forEach((box, i) => {
          box.onclick = (event) => {
            const day = group[i];
            const from = event.shiftKey && anchor ? days.indexOf(anchor) : days.indexOf(day);
            const to = days.indexOf(day);
            for (const d of days.slice(Math.min(from, to), Math.max(from, to) + 1)) {
              if (box.checked) picked.add(d);
              else picked.delete(d);
            }
            anchor = day;
            update();
          };
        });
      }
      body.querySelectorAll("input").forEach((box, i) => {
        box.checked = picked.has(group[i]);
      });
    };
    toggle.onclick = () => {
      body.hidden = !body.hidden;
      toggle.setAttribute("aria-expanded", String(!body.hidden));
      sync();
    };
    month.onchange = () => {
      for (const day of group) {
        if (month.checked) picked.add(day);
        else picked.delete(day);
      }
      anchor = undefined;
      update();
    };
    refresh.push(sync);
    well.append(section);
    sync();
  }
  return picked;
}

export function openExport(trigger: HTMLButtonElement, profile: Profile) {
  const { profileId, destinationRevision, name } = profile;
  const invoke = (action: string, args: object = {}) =>
    window.__TAURI__.core.invoke("shell", { action, profileId, destinationRevision, ...args });
  const now = new Date(),
    bounds = periodBounds(now);
  const dialog = document.createElement("dialog");
  dialog.className = "audit-export sheet flow";
  dialog.setAttribute("aria-labelledby", "heading");
  dialog.innerHTML = exportDialog(now);
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    dialog.querySelector<T>(selector)!;
  const well = find<HTMLElement>(".ex-days");
  const form = find<HTMLFieldSetElement>("fieldset");
  const go = find(".btn"),
    cancel = find(".cancel"),
    close = find(".close");
  const scope = find<HTMLElement>("#scope");
  const error = find<HTMLElement>("[role=alert]");
  let days: Day[] | undefined;
  let picked: Set<Day> | undefined;
  let version = 0;
  let token: string | undefined;

  async function refresh() {
    const request = ++version;
    const period = find<HTMLInputElement>("[name=period]:checked").value as Period;
    well.hidden = period !== "pick";
    error.hidden = true;
    go.disabled = true;
    go.textContent = "Export";
    scope.textContent = "Reading the Audit Trail.";
    try {
      if (!days) {
        const result = (await invoke("auditDays")) as Day[];
        if (!dialog.open || request !== version) return;
        days = result;
        if (days.length) find("[data-when=all]").textContent = span(days.at(-1)!.ts, days[0].ts);
      }
      if (period === "pick" && !picked) picked = dayPicker(well, days, refresh);
      const selected = days.filter(
        (d) =>
          period === "all" ||
          (period === "pick" ? picked?.has(d) : d.ts >= bounds[period] && d.ts < bounds.end),
      );
      find("[data-when=pick]").textContent =
        period === "pick" && selected.length
          ? selected.length === 1
            ? shortDate(selected[0].ts)
            : span(selected.at(-1)!.ts, selected[0].ts)
          : "";
      if (!selected.length) {
        scope.textContent =
          period === "pick" ? "No day ticked." : "No query was decided in this period.";
        return;
      }
      const ranges = rangesFor(selected);
      const { locale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
      const { queries, sessions } = (await invoke("auditCount", { ranges })) as {
        queries: number;
        sessions: number;
      };
      if (!dialog.open || request !== version) return;
      if (queries !== selected.reduce((sum, d) => sum + d.queries, 0)) throw Error();
      scope.innerHTML = `<span>${scopeLine(queries, selected.length, sessions)}</span>`;
      go.textContent = `Export ${formatCount(queries)} ${queries === 1 ? "query" : "queries"}`;
      go.disabled = false;
      go.onclick = async () => {
        const format = find<HTMLInputElement>("[name=format]:checked").value;
        token = crypto.randomUUID();
        form.disabled = go.disabled = true;
        error.hidden = true;
        dialog.setAttribute("aria-busy", "true");
        const spinner = document.createElement("span");
        spinner.className = "spin";
        go.prepend(spinner);
        try {
          if (
            await invoke("exportAudit", {
              token,
              ranges,
              queries,
              format,
              locale,
              timeZone,
              stem: exportStem(name, selected, profile),
            })
          )
            dialog.close();
        } catch {
          error.hidden = false;
        } finally {
          token = undefined;
          spinner.remove();
          dialog.removeAttribute("aria-busy");
          form.disabled = go.disabled = false;
          if (dialog.open) go.focus();
        }
      };
    } catch {
      if (!dialog.open || request !== version) return;
      days = undefined;
      picked = undefined;
      well.replaceChildren();
      scope.innerHTML = 'The audit trail did not load. <button class="act-retry">Retry</button>';
      find("#scope .act-retry").onclick = () => {
        find<HTMLInputElement>("[name=period]:checked").focus();
        void refresh();
      };
    }
  }
  dialog.onchange = (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "period") void refresh();
    if (target.name === "format") error.hidden = true;
  };
  async function dismiss(event: Event) {
    event.preventDefault();
    try {
      if (token) await invoke("cancelAudit", { token });
      dialog.close();
    } catch {
      error.hidden = false;
    }
  }
  dialog.oncancel = cancel.onclick = close.onclick = dismiss;
  dialog.onclose = () => {
    dialog.remove();
    const target =
      trigger.isConnected && !trigger.hidden
        ? trigger
        : document.querySelector<HTMLElement>('[aria-controls="listAudit"]');
    target?.focus({ preventScroll: true });
  };
  document.body.append(dialog);
  showSheet(dialog);
  void refresh();
}
