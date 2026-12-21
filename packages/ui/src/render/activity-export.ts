import type { ActivityEntry, SensitivityRecord } from "@gatekeeper/shared";
import { textSchema } from "../../../sql/src/output";
import { escapeHiddenJson, markBlankRuns, visibleControls } from "../../../sql/src/sanitize";
import { type SchemaContext, sensitivityOf } from "../../../sql/src/schema";
import { csvFormulaGuard, csvQuote } from "../csv";
import { activityLatency, capitalize, dayKey, outcomeMeta } from "../html";
import { mdText as markdownText } from "../markdown";
import { approvalLabel, autoOutcome, heldLocally } from "./auto";

const mdText = (text: string) => markdownText(visibleControls(text));

// The decision's recorded flags when the broker sends a well-formed record, else what the
// SQL text shows. Either way the trail never queries the database it audits.
export function entryFlags(e: ActivityEntry, text: SchemaContext | null): SensitivityRecord | null {
  const r = e.sensitivity;
  if (
    r &&
    typeof r.pii === "boolean" &&
    typeof r.value === "boolean" &&
    typeof r.client === "boolean"
  ) {
    return r;
  }
  return text ? sensitivityOf(text) : null;
}

// Spelled-out sensitivity labels for the export, from the same flags the row chips read.
// Presence only, never which columns, so the export stays as PII-safe as the trail.
export function activityFlagLabels(flags: SensitivityRecord): string[] {
  const labels: string[] = [];
  if (flags.pii) {
    labels.push("PII");
  }
  if (flags.value) {
    labels.push("sensitive value");
  }
  if (flags.client) {
    labels.push("client-data");
  }
  return labels;
}

// Keep only ordering and summary facts in memory. Fetch SQL as the writer consumes it.
export type ActivityRef = Pick<
  ActivityEntry,
  "id" | "sessionId" | "createdAt" | "decidedAt" | "state" | "declinedBy"
>;
type Load = (id: string) => ActivityEntry;
type Flags = (entry: ActivityEntry) => string[];

function recordedOrInferred(e: ActivityEntry): string[] {
  const found = entryFlags(e, null) ?? entryFlags(e, textSchema(e.sql, "postgresql"));
  return found ? activityFlagLabels(found) : [];
}

export function activityFile(
  format: "md" | "csv" | "json",
  entries: ActivityRef[],
  connection: string,
  load: Load,
  flags: Flags = recordedOrInferred,
): Generator<string> {
  if (format === "md") return activityMarkdownDays(entries, connection, load, flags);
  if (format === "csv") return activityCsv(entries, load, flags);
  return activityJson(entries, load, flags);
}

// CommonMark: a fenced block ends at the first line with at least as many backticks as
// its opening fence, so SQL containing ``` needs an opening fence longer than any run in it.
function codeFence(sql: string): string {
  let longest = 0;
  for (const [run] of sql.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

// The whole selection as one document, newest-first entries in, oldest first out: its totals, then
// each day, each session in the order it first appears that day, and each of its decisions.
function* activityMarkdownDays(
  entries: ActivityRef[],
  connectionName: string,
  load: Load,
  flags: Flags,
) {
  const oldestFirst = [...entries].reverse();
  const days = new Map<string, Map<string, ActivityRef[]>>();
  for (const e of oldestFirst) {
    const day = dayKey(e.decidedAt ?? e.createdAt);
    const sessions = days.get(day) ?? new Map<string, ActivityRef[]>();
    days.set(day, sessions);
    const list = sessions.get(e.sessionId) ?? [];
    sessions.set(e.sessionId, list);
    list.push(e);
  }
  const keys = [...days.keys()];
  const lines: string[] = ["# Gatekeeper Audit Trail", ""];
  if (connectionName) {
    lines.push(`- Connection: ${mdText(connectionName)}`);
  }
  if (keys.length === 1) {
    lines.push(`- Day: ${keys[0]}`);
  } else if (keys.length) {
    lines.push(`- Days: ${keys[0]} to ${keys.at(-1)} (${keys.length} days)`);
  }
  const counts = entries.reduce<Record<string, number>>((acc, e) => {
    const label = statusLabel(e);
    acc[label] = (acc[label] ?? 0) + 1;
    return acc;
  }, {});
  const breakdown = Object.entries(counts)
    .map(([label, n]) => `${n} ${capitalize(label)}`)
    .join(" · ");
  lines.push(`- Queries: ${entries.length}${breakdown ? ` (${breakdown})` : ""}`);
  lines.push(`- Sessions: ${new Set(entries.map((e) => e.sessionId)).size}`, "");
  for (const [day, sessions] of days) {
    lines.push(`## ${day}`, "");
    for (const [sessionId, list] of sessions) {
      const first = load(list[0].id);
      const label = first.project?.trim() || first.harness?.trim() || sessionId;
      lines.push(`### ${mdText(label)} (${mdText(sessionId)})`);
      if (first.harness?.trim()) {
        lines.push(`- Harness: ${mdText(first.harness.trim())}`);
      }
      if (first.sessionLabel?.trim()) {
        lines.push(`- Task: ${mdText(first.sessionLabel.trim())}`);
      }
      lines.push("");
      for (const ref of list) {
        const e = ref === list[0] ? first : load(ref.id);
        lines.push(...entryMarkdown(e, flags(e)));
        yield lines.join("\n");
        lines.length = 1;
        lines[0] = "";
      }
    }
  }
  if (!entries.length) yield lines.join("\n");
}

// The outcome word every export writes, as the trail shows it: a statement the gate refused to run
// was not run, not declined.
function statusLabel(e: ActivityRef): string {
  return e.state === "rejected" && e.declinedBy === "gate" ? "not run" : outcomeMeta(e.state).label;
}

// One decision under its session: its time, outcome and intent, the facts recorded with it, then
// its SQL fenced so no backtick run inside can close the block early.
function entryMarkdown(e: ActivityEntry, entryFlags: string[]): string[] {
  const ts = e.decidedAt ?? e.createdAt;
  const status = capitalize(statusLabel(e));
  const intent = e.intent?.trim();
  const lines = [
    `#### ${new Date(ts).toLocaleTimeString()} · ${intent ? `${status} · ${mdText(capitalize(intent))}` : status}`,
  ];
  if (entryFlags?.length) {
    lines.push(`- Flags: ${entryFlags.join(", ")}`);
  }
  const latency = activityLatency(e);
  if (latency !== "—") {
    lines.push(`- Latency: ${latency}`);
  }
  lines.push(`- Request: ${mdText(e.id)}`);
  if (e.approval) lines.push(`- Approval: ${approvalLabel(e.approval)}`);
  // A refused read keeps its evaluation outside any approval: it is written all the same.
  const evaluation = e.approval?.evaluation ?? e.evaluation;
  if (evaluation) lines.push(`- Evaluation: ${mdText(JSON.stringify(evaluation))}`);
  if (e.autoHold || (evaluation && e.approval?.source !== "automatic"))
    lines.push(
      `- Auto mode: ${mdText(autoOutcome(evaluation, e.autoHold))}${heldLocally(evaluation, e.autoHold) ? " Nothing was sent to the evaluator." : ""}`,
    );
  if (e.autoHold) lines.push(`- Auto mode reason: ${mdText(e.autoHold.reason)}`);
  if (e.heavy) lines.push("- Load check: flagged heavy");
  if (e.state === "approved" && e.affectedRows != null) {
    lines.push(`- Rows changed: ${e.affectedRows}`);
  }
  if (e.state === "approved" && e.rowCount != null) {
    lines.push(`- Rows returned: ${e.rowCount}`);
  }
  if (e.reason?.trim()) {
    lines.push(`- Reason: ${mdText(e.reason.trim())}`);
  }
  if (e.error?.trim()) {
    lines.push(`- Error: ${mdText(e.error.trim())}`);
  }
  const sqlBody = readableSql(e.sql);
  const fence = codeFence(sqlBody);
  lines.push("", `${fence}sql`, sqlBody, fence, "");
  return lines;
}

const CSV_HEADER = [
  "session_id",
  "timestamp",
  "status",
  "latency_ms",
  "intent",
  "flags",
  "heavy",
  "request_id",
  "rows_returned",
  "rows_changed",
  "reason",
  "error",
  "sql",
];

function csvField(value: string | number | null): string {
  return typeof value === "string"
    ? csvQuote(csvFormulaGuard(visibleControls(value)))
    : String(value ?? "");
}

// CommonMark treats a lone CR as a line end, and LF-only viewers do not: CRLF shows the break
// in both.
function readableSql(sql: string): string {
  return markBlankRuns(visibleControls(sql).trim()).replace(/\r(?!\n)/g, "\r\n");
}

// session_id leads so exports merge across sessions, and a UTF-8 BOM leads the file so Excel
// reads accented intents as UTF-8. The SQL keeps its line breaks inside its quoted field:
// flattened, a -- comment would run on over the next line and read as hiding it.
function* activityCsv(entries: ActivityRef[], load: Load, flags: Flags) {
  // Excel needs the leading BOM to read accented intents as UTF-8.
  yield `\uFEFF${CSV_HEADER.join(",")}\r\n`;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = load(entries[i].id);
    const ts = e.decidedAt ?? e.createdAt;
    const latency =
      activityLatency(e) !== "—" && e.decidedAt != null ? e.decidedAt - e.createdAt : null;
    yield `${[
      e.sessionId,
      new Date(ts).toISOString(),
      statusLabel(e),
      latency,
      e.intent?.trim() ?? "",
      flags(e).join("; "),
      // Empty when not recorded, never "false": an older decision may have been heavy.
      e.heavy ? "true" : "",
      e.id,
      e.rowCount,
      e.affectedRows ?? null,
      e.reason?.trim() ?? "",
      e.error?.trim() ?? "",
      readableSql(e.sql),
    ]
      .map(csvField)
      .join(",")}\r\n`;
  }
}

// The same session-day timeline as an array of native-typed rows: numbers stay numbers,
// absent optionals are null, and the SQL is the exact text that ran: a marker could not tell a
// hidden character from the same text typed out.
function* activityJson(entries: ActivityRef[], load: Load, flags: Flags) {
  yield "[";
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = load(entries[i].id);
    const ts = e.decidedAt ?? e.createdAt;
    const latencyMs =
      activityLatency(e) !== "—" && e.decidedAt != null ? e.decidedAt - e.createdAt : null;
    const row = {
      session_id: e.sessionId,
      timestamp: new Date(ts).toISOString(),
      status: statusLabel(e),
      latency_ms: latencyMs,
      intent: e.intent?.trim() || null,
      flags: flags(e),
      request_id: e.id,
      rows_returned: e.rowCount ?? null,
      // An entry from before the count existed reads as unknown, never as zero.
      rows_changed: e.affectedRows ?? null,
      reason: e.reason?.trim() || null,
      error: e.error?.trim() || null,
      sql: e.sql,
      ...(e.approval ? { approval: e.approval } : {}),
      ...(e.evaluation ? { evaluation: e.evaluation } : {}),
      ...(e.autoHold ? { autoHold: e.autoHold } : {}),
      ...(e.heavy ? { heavy: true } : {}),
    };
    yield (i === entries.length - 1 ? "\n" : ",\n") +
      escapeHiddenJson(JSON.stringify(row, null, 2)).replace(/^/gm, "  ");
  }
  yield entries.length ? "\n]\n" : "]\n";
}
