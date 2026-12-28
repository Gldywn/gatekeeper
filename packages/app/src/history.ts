import { dayKey } from "../../ui/src/html";
import {
  activityDayBodyHtml,
  activityDaysHtml,
  activityTailError,
  activityTailMore,
} from "../../ui/src/render/activity";
import { emptyListHtml } from "../../ui/src/render/inbox";
import type { ActivityEntry } from "../../ui/src/types";
import { signal } from "./motion";
import type { Profile } from "./profile";
import { vignette } from "./queue";

export type Entry = ActivityEntry & {
  shared?: false;
  sharedAt?: number;
  sentCount: number | null;
  truncated: boolean;
  previousDestination?: true;
};
type Page = { page: Entry[]; more: boolean; labelRevision?: string };

export function historyList(audit: HTMLElement, profile: Profile, selected: () => string) {
  let entries: Entry[] = [];
  let labelRevision: string | undefined;
  let numbers = new Map<string, number>();
  const display = (e: Entry) => ({ ...e, sessionNumber: numbers.get(e.sessionId) });
  let more = false,
    loading = false,
    failed = false,
    unavailable = false;
  const expanded = new Map<string, boolean>();
  const fetchPage = (before?: object) =>
    window.__TAURI__.core.invoke("shell", {
      action: "history",
      id: profile.profileId,
      activation: profile.activation,
      before,
    }) as Promise<Page>;
  function fold(button: HTMLElement, open: boolean) {
    const day = button.dataset.day;
    const section = button.parentElement!;
    if (day && open) {
      const body = section.querySelector<HTMLElement>(".act-day-body")!;
      if (!body.childElementCount)
        body.innerHTML = activityDayBodyHtml(
          entries.filter((e) => dayKey(e.decidedAt ?? e.createdAt) === day).map(display),
          selected(),
          "postgresql",
        );
    }
    section.classList.toggle("collapsed", !open);
    button.setAttribute("aria-expanded", String(open));
  }
  function paint() {
    if (audit.hidden || !audit.isConnected) return;
    const focus = audit.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.row
      : null;
    const content = unavailable
      ? '<div class="act-tail-row act-tail-err" role="status">Unavailable</div>'
      : entries.length
        ? activityDaysHtml(entries.map(display), selected(), "postgresql")
        : emptyListHtml("audit", vignette);
    const tail = unavailable ? "" : failed ? activityTailError() : more ? activityTailMore() : "";
    audit.innerHTML = `<div class="act-body">${content}</div><div class="act-tail" aria-live="polite">${tail}</div>`;
    for (const button of audit.querySelectorAll<HTMLElement>("[data-day],[data-month]")) {
      const open = expanded.get(button.dataset.day ?? button.dataset.month!);
      if (open !== undefined) fold(button, open);
    }
    if (focus)
      audit
        .querySelector<HTMLElement>(`[data-row="${CSS.escape(focus)}"]`)
        ?.focus({ preventScroll: true });
  }
  async function older() {
    const cursor = entries.at(-1);
    if (!cursor || loading || !more) return;
    loading = true;
    let boundary: number | undefined;
    try {
      const result = await fetchPage({ decidedAt: cursor.decidedAt, id: cursor.id });
      if (entries.at(-1)?.id !== cursor.id) return;
      boundary = audit.querySelectorAll("[data-day],[data-month]").length;
      entries.push(...result.page);
      more = result.more;
      failed = false;
    } catch {
      failed = true;
    } finally {
      loading = false;
      paint();
      if (boundary !== undefined)
        signal(audit.querySelectorAll("[data-day],[data-month]").item(boundary), "seam");
    }
  }
  audit.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-act-older],[data-act-retry]")) return void older();
    const button = event.target.closest<HTMLElement>("[data-day],[data-month]");
    if (!button) return;
    const open = button.getAttribute("aria-expanded") !== "true";
    expanded.set(button.dataset.day ?? button.dataset.month!, open);
    fold(button, open);
  });
  return {
    paint,
    shared(id: string, at: number) {
      const entry = entries.find((e) => e.id === id);
      if (entry) {
        delete entry.shared;
        entry.sharedAt = at;
      }
    },
    find(id: string) {
      const entry = entries.find((e) => e.id === id);
      return entry && display(entry);
    },
    get labelRevision() {
      return labelRevision;
    },
    unavailable: () => unavailable,
    empty: () => !unavailable && !entries.length,
    async refresh(current: Map<string, number>) {
      numbers = current;
      const result = await fetchPage().catch(() => null);
      unavailable = !result;
      if (!result) {
        entries = [];
        more = failed = false;
        return [];
      }
      const count = profile.settings.recentlyResolved;
      // More than a page can be new after an absence. Read down to what this list already shows,
      // or the request open in it would close.
      const known = new Set(entries.map((e) => e.id));
      const meets = (page: Entry[]) => page.some((e) => known.has(e.id));
      let met = meets(result.page);
      while (result.more && audit.isConnected) {
        const cursor = result.page.at(-1);
        const short = result.page.length < count || (!met && known.has(selected()));
        if (!cursor || !short) break;
        const next = await fetchPage({ decidedAt: cursor.decidedAt, id: cursor.id });
        if (!next.page.length) break;
        met ||= meets(next.page);
        result.page.push(...next.page);
        result.more = next.more;
      }
      const seen = new Set(result.page.map((e) => e.id));
      let labelsReady = true;
      if (entries.length && result.more && entries.some((e) => seen.has(e.id))) {
        // A new decision shifts page boundaries. Refresh names without replacing older SQL or the selection.
        if (labelRevision !== result.labelRevision) {
          const ids = [...new Map(entries.map((e) => [e.sessionId, e.id])).values()];
          const labels = new Map<string, string>();
          for (let i = 0; i < ids.length; i += 256) {
            const batch = (await window.__TAURI__.core
              .invoke("shell", {
                action: "history",
                id: profile.profileId,
                activation: profile.activation,
                labelsFor: ids.slice(i, i + 256),
              })
              .catch(() => null)) as { sessionId: string; label: string }[] | null;
            if (!batch) {
              labelsReady = false;
              break;
            }
            for (const { sessionId, label } of batch) labels.set(sessionId, label);
          }
          if (labelsReady)
            for (const e of entries) e.sessionLabel = labels.get(e.sessionId) ?? e.sessionLabel;
        }
        entries = [...result.page, ...entries.filter((e) => !seen.has(e.id))];
      } else {
        entries = result.page;
        more = result.more;
      }
      if (labelsReady) labelRevision = result.labelRevision;
      return result.page.slice(0, count).map(display);
    },
  };
}
