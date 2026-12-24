import { dayKey } from "../../ui/src/html";
import {
  activityDayBodyHtml,
  activityDaysHtml,
  activityTailError,
  activityTailMore,
} from "../../ui/src/render/activity";
import { emptyListHtml } from "../../ui/src/render/inbox";
import type { ActivityEntry } from "../../ui/src/types";
import { type Agent, namedSessions } from "./access";
import type { Profile } from "./profile";
import { vignette } from "./queue";

export type Entry = ActivityEntry & {
  sentCount: number | null;
  truncated: boolean;
  previousDestination?: true;
};
type Page = { page: Entry[]; more: boolean; held?: { sessionId: string; label: string }[] };

export function historyList(audit: HTMLElement, profile: Profile, selected: () => string) {
  let entries: Entry[] = [];
  let names = new Map<string, string>();
  const display = <T extends Pick<Entry, "sessionId" | "sessionLabel">>(entry: T) => {
    const name = names.get(entry.sessionId);
    return name ? { ...entry, sessionLabel: name } : entry;
  };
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
        : emptyListHtml("audit", vignette, profile);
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
    display,
    get names() {
      return names;
    },
    find(id: string) {
      const entry = entries.find((e) => e.id === id);
      return entry && display(entry);
    },
    unavailable: () => unavailable,
    empty: () => !unavailable && !entries.length,
    async refresh(agents: Agent[]) {
      const result = await fetchPage().catch(() => null);
      const live = agents.flatMap(namedSessions);
      names = new Map(live.map((s) => [s.sessionId, s.name]));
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
      for (const { sessionId, label } of result.held ?? []) {
        if (!names.has(sessionId)) names.set(sessionId, label);
      }
      if (entries.length && result.more && entries.some((e) => seen.has(e.id))) {
        // An older page can outlive a session. Keep its last label without a live number.
        const labels = new Map(live.map((s) => [s.sessionId, s.label]));
        for (const s of result.held ?? []) labels.set(s.sessionId, s.label);
        for (const e of result.page) labels.set(e.sessionId, e.sessionLabel);
        const older = entries.filter((e) => !seen.has(e.id));
        for (const e of older) e.sessionLabel = labels.get(e.sessionId) ?? e.sessionLabel;
        entries = [...result.page, ...older];
      } else {
        entries = result.page;
        more = result.more;
      }
      return result.page.slice(0, count).map(display);
    },
  };
}
