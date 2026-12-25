import type { SensitivityRecord } from "@gatekeeper/shared";
import type { RiskClass } from "../../../sql/src/risk";
import {
  capitalize,
  clock,
  EXECUTION_UNKNOWN,
  escapeHtml,
  escapeName,
  formatCount,
  relAge,
} from "../html";
import {
  agentBadge,
  checkIcon,
  clockIcon,
  gaugeIcon,
  helpCircleIcon,
  historyIcon,
  messageIcon,
  pencilIcon,
  shieldQuestionIcon,
  trashIcon,
} from "../icons";
import type { ActivityEntry, Card, ConnectionName, HistItem } from "../types";
import { AUTO_APPROVED, autoIcon } from "./auto";
import { mention } from "./connection";
import { CANCELLED_NOTE } from "./detail";
import { AUTO_EVALUATING, evalNote, requestTitle, UNKNOWN_WORD } from "./queue";
import { statusIcon } from "./status";

// The Inbox: one list on the left (the queue, or the Audit Trail), the selected item in full
// on the right. Rows here are compact and selectable; the full card and the detail keep their
// own renderers so every gate and annotation stays in one place.

const RISK_WORD: Partial<Record<RiskClass, string>> = {
  unknown: UNKNOWN_WORD,
  write: "Write",
  destructive: "Destructive",
};

// A write, a destructive or an unknown statement says so by an icon before the time; a read
// carries none.
function riskIcon(cls: RiskClass): string {
  const word = RISK_WORD[cls];
  if (!word) return "";
  const icon =
    cls === "destructive" ? trashIcon : cls === "unknown" ? shieldQuestionIcon : pencilIcon;
  return `<span class="ix-risk ${cls}" title="${word}">${icon}<span class="sr-only">${word}</span></span>`;
}

const HEAVY_MARK = `<span class="ix-risk heavy" title="Heavy query">${gaugeIcon}<span class="sr-only">Heavy query</span></span>`;

export function sessionNameHtml(
  name: string,
  number: number | undefined,
  cls: "ix-who" | "pd-name" | "act-sess-name" | "ac-name" | "access-session",
  context?: string,
) {
  const text = escapeName(name);
  const title = text + (number ? ` #${number}` : "") + (context ? ` · ${escapeName(context)}` : "");
  if (!number) return `<span class="${cls}" title="${title}">${text}</span>`;
  return `<span class="${cls} numbered" title="${title}"><span class="session-text">${text}</span><span class="session-number" role="img" aria-label="Session ${number}"> #${number}</span></span>`;
}

export function sessionHtml(
  session: Card["session"],
  fallback: string,
  cls: "ix-who" | "pd-name" | "act-sess-name" | "approval",
): string {
  // The host puts the registered agent name, including its number, in project.
  const harness = session?.harness?.trim() || null;
  const agent = session?.project?.trim() || harness || undefined;
  const name = session?.sessionLabel?.trim() || agent || fallback;
  const context =
    cls === "approval" && session
      ? [agent !== name && agent, session.sessionId].filter(Boolean).join(" · ")
      : undefined;
  return (
    agentBadge(harness, agent, agent === name) +
    sessionNameHtml(name, session?.sessionNumber, cls === "approval" ? "pd-name" : cls, context)
  );
}

// A pending proposal: the held dot, the pulsing one while Auto mode evaluates it, or the spinner
// once it runs, then the intent, who asked, and the clock that matters for its state.
export function queueRowHtml(
  card: Card,
  cls: RiskClass,
  selected: boolean,
  now = Date.now(),
): string {
  const { run } = card;
  // While Auto mode evaluates, the held dot turns cyan and pulses; the sentence says it to a
  // screen reader, and to anyone the colour alone does not reach once the detail opens.
  const mark = run
    ? '<span class="spin" aria-hidden="true"></span>'
    : card.autoStatus === AUTO_EVALUATING
      ? `<span class="ix-dot eval" aria-hidden="true"></span><span class="sr-only">${escapeHtml(evalNote(card.autoModel))}</span>`
      : '<span class="ix-dot" aria-hidden="true"></span>';
  const left = card.expiresAt - now;
  const side = run
    ? `<span class="ix-side run" data-run="${escapeHtml(card.id)}">${clock(now - run.startedAt)}</span>`
    : `<span class="ix-side${left <= 45_000 ? " low" : ""}" data-lease>${clock(left)}</span>`;
  const title = card.intent ? capitalize(card.intent) : card.id;
  return `<button class="ix-row pend" type="button" data-row="${escapeHtml(card.id)}" data-select="card" aria-current="${selected}">
      <span class="ix-mark">${mark}</span>
      <span class="ix-main"><span class="ix-title">${escapeHtml(title)}</span><span class="ix-meta">${sessionHtml(card.session, card.sessionId, "ix-who")}</span></span>
      <span class="ix-end">${riskIcon(cls)}${side}</span>
    </button>`;
}

// Neither a success nor a failure: the query may have run, but its outcome was never confirmed.
// Only the service's reserved error says so, never words an execution error could hold.
function unconfirmed(item: HistItem): boolean {
  return item.status === "failed" && item.note === EXECUTION_UNKNOWN;
}

// The class recorded with the decision. One from before classes were recorded has none, and is
// never classified again with a later parser.
export function recordedClass({ verdict }: HistItem): RiskClass {
  return !verdict || verdict === "blocked" ? "unknown" : verdict;
}

// A change reports the affected count first. The detail keeps the full receipt.
function rowFact(item: HistItem): string {
  if (item.status === "rejected") return "Declined";
  if (item.status === "failed") return unconfirmed(item) ? "Unconfirmed" : "Failed";
  if (item.status === "expired") return item.note === CANCELLED_NOTE ? "Cancelled" : "Expired";
  const r = item.result;
  if (r?.affectedRows != null) return `${formatCount(r.affectedRows)} affected`;
  // A write's empty result set says nothing about what it did.
  if (r?.rowCount != null && (recordedClass(item) === "read" || r.rowCount > 0)) {
    return `${formatCount(r.rowCount)} ${r.rowCount === 1 ? "row" : "rows"}`;
  }
  return "Completed";
}

function rowGlyph(item: HistItem): string {
  const glyph = (cls: string, icon: string, label: string) =>
    `<span class="hstate ${cls}" title="${label}" aria-label="${label}">${icon}</span>`;
  if (item.status === "approved" && item.approval?.source === "automatic") {
    return glyph("auto", autoIcon, AUTO_APPROVED);
  }
  if (unconfirmed(item)) return glyph("expired", helpCircleIcon, "Unconfirmed");
  if (item.status === "expired" && item.note === CANCELLED_NOTE) {
    return glyph("expired", clockIcon, "Cancelled");
  }
  return statusIcon(item.status);
}

// The condensed sensitivity flags on a row: presence only, never which columns.
function activityFlagsHtml(flags: SensitivityRecord): string {
  let html = "";
  if (flags.pii) {
    html += '<span class="act-flag pii">PII</span>';
  }
  if (flags.value) {
    html += '<span class="act-flag val">Value</span>';
  }
  if (flags.client) {
    html += '<span class="act-flag client">Client</span>';
  }
  return html;
}

// A decided request, local (Recently resolved) or from the Audit Trail, two by two: title, then
// flags and time; who asked, then one fact. Under a session head (`grouped`) the head already
// names who asked, so the fact takes that slot.
export function doneRowHtml(
  item: HistItem,
  selected: boolean,
  select: "hist" | "audit",
  time: string,
  databaseType = "postgresql",
  flags: SensitivityRecord | null = null,
  grouped = false,
): string {
  const title = requestTitle(item, databaseType);
  const cls = recordedClass(item);
  // The class, load and sensitivity marks only where the query ran (or may have): a declined,
  // expired, cancelled or failed one touched nothing worth marking. The detail keeps all.
  const ran = item.status === "approved" || unconfirmed(item);
  const marks = ran ? `${riskIcon(cls)}${item.heavy ? HEAVY_MARK : ""}` : "";
  const flagsHtml =
    flags && ran ? `<span class="act-flags">${activityFlagsHtml(flags)}</span>` : "";
  const meta = grouped
    ? ""
    : `<span class="ix-meta">${sessionHtml(item.session, item.session?.sessionId || item.id, "ix-who")}</span>`;
  return `<button class="ix-row done${grouped ? " grouped" : ""}" type="button" data-row="${escapeHtml(item.id)}" data-select="${select}" aria-current="${selected}">
      <span class="ix-mark">${rowGlyph(item)}</span>
      <span class="ix-title">${title}</span>
      <span class="ix-top">${marks}${flagsHtml}${time}</span>
      ${meta}<span class="ix-fact">${escapeHtml(rowFact(item))}</span>
    </button>`;
}

export function recentRowHtml(
  item: HistItem,
  selected: boolean,
  databaseType = "postgresql",
): string {
  return doneRowHtml(
    item,
    selected,
    "hist",
    `<span class="hage" data-age="${item.resolvedAt}">${relAge(item.resolvedAt)}</span>`,
    databaseType,
    item.sensitivity ?? null,
  );
}

export function groupHeadHtml(label: string, count: number, hot = false): string {
  return `<div class="ix-group${hot ? " hot" : ""}">${label}<span class="n">${count || ""}</span></div>`;
}

// The service's record of a decision, shaped for Recently resolved, the Audit Trail and the shared
// detail. No rows: the history serves only the counts and whether the sealed rows were kept.
export function auditItem(e: ActivityEntry, connection: HistItem["connection"]): HistItem {
  const reason = e.state === "rejected" ? e.reason?.trim() : undefined;
  const counted = e.state === "approved" && (e.rowCount != null || e.affectedRows != null);
  return {
    id: e.id,
    verdict: e.verdict,
    status:
      e.state === "approved" || e.state === "rejected" || e.state === "failed"
        ? e.state
        : "expired",
    // A failure's error, or what tells a cancelled request from an expired one.
    note:
      e.state === "failed"
        ? e.error?.trim() || "query failed"
        : e.state === "cancelled"
          ? CANCELLED_NOTE
          : "",
    sql: e.sql,
    resolvedAt: e.decidedAt ?? e.createdAt,
    connection,
    session: {
      sessionId: e.sessionId,
      harness: e.harness,
      project: e.project,
      sessionLabel: e.sessionLabel,
      sessionNumber: e.sessionNumber,
    },
    intent: e.intent ?? undefined,
    result: counted
      ? {
          fields: [],
          rows: [],
          rowCount: e.rowCount,
          ...(e.affectedRows != null ? { affectedRows: e.affectedRows } : {}),
          truncated: false,
        }
      : undefined,
    // What the agent received; it reads as typed words only when the record says a person typed it.
    ...(reason ? { sent: reason } : {}),
    ...(reason && e.declinedBy === "human" && e.reasonTyped ? { reason } : {}),
    ...(e.state === "rejected" && e.declinedBy ? { declinedBy: e.declinedBy } : {}),
    ...(e.heavy === true ? { heavy: true } : {}),
    approval: e.approval,
  };
}

// An empty list is one composition; its group heads arrive with the first row. With decisions
// below it, an empty Pending approval keeps its head over a smaller one.
export function emptyListHtml(
  list: "queue" | "pending" | "audit",
  illustration: (icon: string) => string,
  connection?: ConnectionName,
): string {
  const [icon, title, sub] = connection
    ? [
        historyIcon,
        "Audit Trail is empty",
        `Every decision on${mention(connection, " ")}is kept here.`,
      ]
    : [clockIcon, "Queue is empty", "Proposals waiting for your review<br>show up here."];
  return `<div class="em-hive-wrap${list === "pending" ? " compact" : ""}">
      ${illustration(icon)}
      <div class="em-center"><b>${title}</b><span>${sub}</span></div>
    </div>`;
}

export function stepsHtml(title: string, steps: [string, string, string][]): string {
  const items = steps
    .map(
      ([icon, head, rest]) =>
        `<li><span class="em-tile">${icon}</span><span><b>${head}</b> ${rest}</span></li>`,
    )
    .join("");
  return `<div class="em-steps"><div class="em-steps-title">${title}</div><ol>${items}</ol></div>`;
}

export interface PaneEmptyContext {
  // The Audit Trail loaded and holds no decision for this connection.
  auditEmpty: boolean;
  connection: ConnectionName;
  illustration: string;
}

// What the right pane shows with nothing selected, beside a list that has something to select.
// With no decision yet in the Audit Trail, what it will keep.
export function paneEmptyHtml(
  waiting: number,
  tab: "queue" | "audit",
  ctx: PaneEmptyContext,
): string {
  if (tab === "audit") {
    return ctx.auditEmpty
      ? stepsHtml(`What the Audit Trail keeps for${mention(ctx.connection)}`, [
          [messageIcon, "What was asked", "the SQL, the agent's intent and its session."],
          [checkIcon, "Who decided", "you or Auto mode, and when."],
          [
            historyIcon,
            "How it ended",
            "completed, declined, failed, cancelled or expired, with the rows it returned.",
          ],
        ])
      : `<div class="pane-empty">${ctx.illustration}<span class="pe-title">Select an entry</span><span class="pe-sub">Its query, its outcome and who asked appear here.</span></div>`;
  }
  const what = waiting === 1 ? "1 proposal waits for you" : `${waiting} proposals wait for you`;
  return `<div class="pane-empty">${ctx.illustration}<span class="pe-title">${what}</span><span class="pe-sub">Select one on the left to review it.</span></div>`;
}
