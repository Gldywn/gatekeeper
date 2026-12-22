import { dayKey } from "../../ui/src/html";
import {
  activityDayBodyHtml,
  activityDaysHtml,
  activityTailError,
  activityTailMore,
} from "../../ui/src/render/activity";
import { emptyListHtml } from "../../ui/src/render/inbox";
import type { ActivityEntry } from "../../ui/src/types";
import type { Profile } from "./profile";
import { vignette } from "./queue";

export type Entry = ActivityEntry & {
  sentCount: number | null;
  truncated: boolean;
  previousDestination?: true;
};
type Page = { page: Entry[]; more: boolean };

export function historyList(audit: HTMLElement, profile: Profile, selected: () => string) {
  let entries: Entry[] = [];
  let more = false,
    loading = false,
    failed = false,
    unavailable = false;
  const expanded = new Map<string, boolean>();
  const fetchPage = (before?: object) =>
    window.__TAURI__.core.invoke("shell", {
      action: "history",
      id: profile.profileId,
      before,
    }) as Promise<Page>;
  function fold(button: HTMLElement, open: boolean) {
    const day = button.dataset.day;
    const section = button.parentElement!;
    if (day && open) {
      const body = section.querySelector<HTMLElement>(".act-day-body")!;
      if (!body.childElementCount)
        body.innerHTML = activityDayBodyHtml(
          day,
          entries.filter((e) => dayKey(e.decidedAt ?? e.createdAt) === day),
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
        ? activityDaysHtml(entries, selected(), "postgresql")
        : emptyListHtml("audit", profile, vignette);
    const tail = unavailable
      ? ""
      : failed
        ? activityTailError(false, false)
        : more
          ? activityTailMore()
          : "";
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
    try {
      const result = await fetchPage({ decidedAt: cursor.decidedAt, id: cursor.id });
      if (entries.at(-1)?.id !== cursor.id) return;
      entries.push(...result.page);
      more = result.more;
      failed = false;
    } catch {
      failed = true;
    } finally {
      loading = false;
      paint();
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
    find: (id: string) => entries.find((e) => e.id === id),
    unavailable: () => unavailable,
    empty: () => !unavailable && !entries.length,
    async refresh() {
      const result = await fetchPage().catch(() => null);
      unavailable = !result;
      if (!result) {
        entries = [];
        more = failed = false;
        return [];
      }
      const count = profile.settings.recentlyResolved;
      while (result.more && result.page.length < count) {
        const cursor = result.page.at(-1);
        if (!cursor) break;
        const next = await fetchPage({ decidedAt: cursor.decidedAt, id: cursor.id });
        if (!next.page.length) break;
        result.page.push(...next.page);
        result.more = next.more;
      }
      const seen = new Set(result.page.map((e) => e.id));
      if (entries.length && result.more && entries.some((e) => seen.has(e.id))) {
        entries = [...result.page, ...entries.filter((e) => !seen.has(e.id))];
      } else {
        entries = result.page;
        more = result.more;
      }
      return result.page.slice(0, count);
    },
  };
}
