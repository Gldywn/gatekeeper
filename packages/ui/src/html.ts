import { visibleControls } from "../../sql/src/sanitize";
import type { ActivityEntry, SessionMeta } from "./types";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A name read from the SQL shows its hidden characters as the SQL block does.
export function escapeName(name: string): string {
  return escapeHtml(visibleControls(name));
}

// The HTML parser reads a raw CR as LF; the reference keeps it, so SQL keeps its own line
// endings on screen and in Copy SQL. Prose keeps escapeHtml, and its CR its line break.
export function escapeSql(sql: string): string {
  return escapeHtml(sql).replace(/\r/g, "&#13;");
}

// Display polish for an agent-written intent: force the first character upper,
// in case it arrived lowercase. A non-letter first char is left as-is.
export function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? "0" : ""}${r}`;
}

// Recently resolved now reaches back past this session, so ages run on to hours and days.
export function relAge(createdAt: number): string {
  const s = Math.max(0, Math.round((Date.now() - createdAt) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3_600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3_600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export function sessionDisplayName(session: SessionMeta | null, fallback: string): string {
  const project = session?.project?.trim();
  if (project) {
    return project;
  }
  const harness = session?.harness?.trim();
  return harness || session?.sessionId || fallback;
}

// Local calendar-day key (YYYY-MM-DD) that groups the activity feed by day.
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-${`${d.getDate()}`.padStart(2, "0")}`;
}

export function dayLabel(ts: number): string {
  const key = dayKey(ts);
  const now = Date.now();
  if (key === dayKey(now)) {
    return "Today";
  }
  if (key === dayKey(now - 86_400_000)) {
    return "Yesterday";
  }
  return new Date(ts).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function clockTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export const EXECUTION_UNKNOWN = "execution_unknown";

// The word for a terminal state. A rejection is a one-click decline, not a changes-requested
// round trip.
export function outcomeLabel(state: string): string {
  return state === "rejected" ? "declined" : state;
}

// Proposal-to-decision delay (decidedAt - createdAt), not the query's execution time,
// which we never capture. Kept only as raw export data; the trail UI shows rows instead.
export function activityLatency(e: ActivityEntry): string {
  if (e.state !== "approved" && e.state !== "failed") {
    return "—";
  }
  if (e.decidedAt == null) {
    return "—";
  }
  const ms = e.decidedAt - e.createdAt;
  if (ms < 0) {
    return "—";
  }
  return ms >= 500 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

// Thousands separators without toLocaleString, so the rendered count is byte-stable
// regardless of the host's locale.
export function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Facts on one line, set apart by the stylesheet. A request's own line leads with its id.
export function factsLine(items: string[], kind: "meta" | "dt-sub" = "meta"): string {
  return `<div class="${kind} parts">${items.map((s, i) => (i === 0 && kind === "meta" ? `<code>${s}</code>` : `<span>${s}</span>`)).join("")}</div>`;
}
