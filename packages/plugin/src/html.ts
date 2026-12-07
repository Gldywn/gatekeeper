import { visibleControls } from "./sql/sanitize";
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

const SQL_KEYWORDS = /\b(SELECT|INSERT|UPDATE|DELETE|DROP|TRUNCATE|WHERE)\b/g;

// Prose that names SQL keywords, escaped, each keyword in the one style keywords take in
// prose (`code.kw`), so no copy styles them by hand.
export function withSqlKeywords(text: string): string {
  return escapeHtml(text).replace(SQL_KEYWORDS, '<code class="kw">$1</code>');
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

const HIST_SQL_PREVIEW_CHARS = 140;

// Truncate the raw SQL before highlight()/escapeHtml() run, so highlight() only
// ever wraps complete substrings; slicing already-highlighted HTML could cut a tag.
export function previewSql(sql: string): string {
  const flat = visibleControls(sql).replace(/\s+/g, " ").trim();
  return flat.length > HIST_SQL_PREVIEW_CHARS
    ? `${flat.slice(0, HIST_SQL_PREVIEW_CHARS)}...`
    : flat;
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

// Map a terminal state to the shared status tokens: green approved, red
// rejected/failed, faint for the neutral terminals (expired/cancelled).
export function outcomeMeta(state: string): { cls: "ok" | "no" | "mut"; label: string } {
  if (state === "approved") {
    return { cls: "ok", label: "approved" };
  }
  if (state === "rejected") {
    // A rejection is a one-click decline, not a changes-requested round trip.
    return { cls: "no", label: "declined" };
  }
  if (state === "failed") {
    return { cls: "no", label: "failed" };
  }
  return { cls: "mut", label: state };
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

// The short outcome note on a collapsed row: a scalar row count, the rejection
// reason, or the failure error. Never any row content.
export function activityNote(e: ActivityEntry): string {
  if (e.state === "approved") {
    return e.rowCount != null ? `${e.rowCount} rows` : "";
  }
  if (e.state === "rejected") {
    return e.reason ?? "";
  }
  if (e.state === "failed") {
    return e.error ?? "";
  }
  return "";
}

// Two different facts about an approved query: how many rows it returned, and how many a
// write changed. They are never merged, an absent count is unknown and says nothing, and a
// known zero is an answer worth printing.
// Thousands separators without toLocaleString, so the rendered count is byte-stable
// regardless of the host's locale.
export function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function rowsLabel(n: number, verb: "returned" | "changed"): string {
  return `${formatCount(n)} ${n === 1 ? "row" : "rows"} ${verb}`;
}

/** The known counts of an approved query, in reading order, or "" when none is known. */
export function countsLabel(counts: {
  rowCount?: number | null;
  affectedRows?: number | null;
}): string {
  const parts: string[] = [];
  if (typeof counts.affectedRows === "number") {
    parts.push(rowsLabel(counts.affectedRows, "changed"));
  }
  if (typeof counts.rowCount === "number") {
    parts.push(rowsLabel(counts.rowCount, "returned"));
  }
  return parts.join(" \u00b7 ");
}
