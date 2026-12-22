import type { SensitivityRecord } from "@gatekeeper/shared";
import { classifyQuery, type RiskClass } from "../../../sql/src/classify";
import { countsRows } from "../../../sql/src/inspect";
import {
  capitalize,
  clock,
  EXECUTION_UNKNOWN,
  escapeHtml,
  formatCount,
  relAge,
  rowsLabel,
  sessionDisplayName,
} from "../html";
import {
  agentBadge,
  botIcon,
  checkIcon,
  clockIcon,
  gaugeIcon,
  harnessIcon,
  helpCircleIcon,
  historyIcon,
  messageIcon,
  pencilIcon,
  shieldQuestionIcon,
  terminalIcon,
  trashIcon,
  xCircleIcon,
} from "../icons";
import type {
  ActivityEntry,
  Card,
  ConnectionName,
  HistItem,
  Presence,
  SessionRoster,
} from "../types";
import { autoIcon } from "./auto";
import { mention } from "./connection";
import { CANCELLED_NOTE, NOT_DELIVERED_NOTE } from "./detail";
import { AUTO_EVALUATING, busyLabel, evalNote, requestTitle, UNKNOWN_WORD } from "./queue";
import { rosterRow } from "./roster";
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

// The load check's gauge after the class icon, as the card's Heavy query badge follows its class.
const HEAVY_MARK = `<span class="ix-risk heavy" title="Heavy query">${gaugeIcon}<span class="sr-only">Heavy query</span></span>`;

function who(session: Card["session"], fallback: string): string {
  return escapeHtml(sessionDisplayName(session, fallback));
}

// A pending proposal: the held dot (or the Auto bolt while Jev evaluates it, or the spinner
// once it left "ready"), the intent, who asked, and the clock that matters for its state.
export function queueRowHtml(
  card: Card,
  cls: RiskClass,
  selected: boolean,
  now = Date.now(),
): string {
  const evaluating = card.state === "ready" && card.autoStatus === AUTO_EVALUATING;
  // While Auto mode evaluates, the held dot turns cyan and pulses; the sentence says it to a
  // screen reader, and to anyone the colour alone does not reach once the detail opens.
  const mark =
    card.state !== "ready"
      ? '<span class="spin" aria-hidden="true"></span>'
      : evaluating
        ? `<span class="ix-dot eval" aria-hidden="true"></span><span class="sr-only">${escapeHtml(evalNote(card.autoModel))}</span>`
        : '<span class="ix-dot" aria-hidden="true"></span>';
  let side: string;
  if (card.state === "executing" && card.run) {
    side = `<span class="ix-side run" data-run="${escapeHtml(card.id)}">${clock(now - card.run.startedAt)}</span>`;
  } else if (card.state !== "ready") {
    side = `<span class="ix-side busy">${busyLabel(card.state)}</span>`;
  } else {
    const left = card.expiresAt - now;
    side = `<span class="ix-side${left <= 45_000 ? " low" : ""}" data-lease>${clock(left)}</span>`;
  }
  const title = card.intent ? capitalize(card.intent) : card.id;
  return `<button class="ix-row pend" type="button" data-row="${escapeHtml(card.id)}" data-select="card" aria-current="${selected}">
      <span class="ix-mark">${mark}</span>
      <span class="ix-main"><span class="ix-title">${escapeHtml(title)}</span><span class="ix-meta">${agentBadge(card.session?.harness?.trim() || null)}<span class="ix-who">${who(card.session, card.sessionId)}</span></span></span>
      <span class="ix-end">${riskIcon(cls)}${side}</span>
    </button>`;
}

// Neither a success nor a failure: the query may have run, but its outcome was never confirmed.
// The server's reserved error says so, or locally the plugin's own outcome, never a note whose
// words could be an execution error.
function unconfirmed(item: HistItem): boolean {
  if (item.status !== "failed") return false;
  return item.note === EXECUTION_UNKNOWN || item.outcome === NOT_DELIVERED_NOTE;
}

export function recordedClass(item: HistItem, databaseType: string): RiskClass {
  if (item.verdict === undefined) return classifyQuery(item.sql, databaseType).class;
  return !item.verdict || item.verdict === "blocked" ? "unknown" : item.verdict;
}

// A change reports the affected count first. The detail keeps the full receipt.
export function rowFact(item: HistItem, databaseType: string): string {
  if (item.status === "rejected") return item.declinedBy === "gate" ? "Not run" : "Declined";
  if (item.status === "failed") return unconfirmed(item) ? "Unconfirmed" : "Failed";
  if (item.status === "expired") return item.note === CANCELLED_NOTE ? "Cancelled" : "Expired";
  const r = item.result;
  if (
    r?.affectedRows != null &&
    (item.verdict !== undefined || countsRows(item.sql, databaseType))
  ) {
    return `${formatCount(r.affectedRows)} affected`;
  }
  // A write's empty result set says nothing about what it did.
  if (r?.rowCount != null && (recordedClass(item, databaseType) === "read" || r.rowCount > 0)) {
    return `${formatCount(r.rowCount)} ${r.rowCount === 1 ? "row" : "rows"}`;
  }
  return "Completed";
}

function rowGlyph(item: HistItem): string {
  const glyph = (cls: string, icon: string, label: string) =>
    `<span class="hstate ${cls}" title="${label}" aria-label="${label}">${icon}</span>`;
  if (item.status === "approved" && item.approval?.source === "automatic" && !item.autoHold) {
    return glyph("auto", autoIcon, "Approved automatically");
  }
  // The load check declined it, not you: its gauge, as Auto mode's approvals show its bolt.
  if (item.status === "rejected" && item.autoDenied) {
    return glyph("rejected", gaugeIcon, "Declined by the load check");
  }
  if (unconfirmed(item)) return glyph("expired", helpCircleIcon, "Unconfirmed");
  if (item.status === "rejected" && item.declinedBy === "gate") {
    return glyph("expired", xCircleIcon, "Not run");
  }
  if (item.status === "expired" && item.note === CANCELLED_NOTE) {
    return glyph("expired", clockIcon, "Cancelled");
  }
  return statusIcon(item.status);
}

// Auto mode evaluated or held this read but a human decided: a quiet bolt says it was involved.
// When Auto mode approved it, the row's own glyph is already the bolt.
function autoFlag(item: Pick<HistItem, "status" | "approval" | "evaluation" | "autoHold">): string {
  const evaluation = item.approval?.evaluation ?? item.evaluation;
  // The final hold outranks an automatic approval a withdrawn attempt left on record.
  if (
    (item.approval?.source === "automatic" && !item.autoHold) ||
    (!evaluation && !item.autoHold)
  ) {
    return "";
  }
  // Only what the record establishes: a human approval names its decider, an attempted
  // submission is not a local stop, and a failure outranks an answer this plugin refused.
  const label = item.autoHold?.failure
    ? "Auto mode did not finish evaluating this read"
    : evaluation
      ? item.status === "approved" && item.approval?.source === "human"
        ? "Evaluated by Auto mode, decided by you"
        : "Evaluated by Auto mode"
      : item.autoHold?.sent
        ? "Auto mode did not finish evaluating this read"
        : "Auto mode stopped this read before evaluation";
  return `<span class="act-flag auto" title="${label}" aria-label="${label}">${autoIcon}</span>`;
}

// The condensed sensitivity flags on a row: presence only, never which columns.
export function activityFlagsHtml(flags: SensitivityRecord): string {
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
  const cls = recordedClass(item, databaseType);
  // The class, load and sensitivity marks only where the query ran (or may have): a declined,
  // expired, cancelled, blocked or failed one touched nothing worth marking. The detail keeps all.
  const ran = item.status === "approved" || unconfirmed(item);
  const marks = ran ? `${riskIcon(cls)}${item.heavy ? HEAVY_MARK : ""}` : "";
  const flagsHtml =
    flags && ran ? `<span class="act-flags">${activityFlagsHtml(flags)}</span>` : "";
  const meta = grouped
    ? ""
    : `<span class="ix-meta">${agentBadge(item.session?.harness?.trim() || null)}<span class="ix-who">${who(item.session, item.id)}</span></span>`;
  return `<button class="ix-row done${grouped ? " grouped" : ""}" type="button" data-row="${escapeHtml(item.id)}" data-select="${select}" aria-current="${selected}">
      <span class="ix-mark">${rowGlyph(item)}</span>
      <span class="ix-title">${title}</span>
      <span class="ix-top">${marks}${autoFlag(item)}${flagsHtml}${time}</span>
      ${meta}<span class="ix-fact">${escapeHtml(rowFact(item, databaseType))}</span>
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

// The server's record of a decision, shaped for Recently resolved, the Audit Trail and the shared
// detail. No rows: /activity serves only the counts and whether the sealed rows were kept.
export function auditItem(e: ActivityEntry, connection: HistItem["connection"]): HistItem {
  const status =
    e.state === "approved" || e.state === "rejected" || e.state === "failed" ? e.state : "expired";
  // The row's one fact: what an approved write changed, else what the query returned, never a
  // filler when the count is unknown. The detail shows both counts.
  const note =
    e.state === "approved"
      ? e.affectedRows != null
        ? rowsLabel(e.affectedRows, "changed")
        : e.rowCount != null
          ? rowsLabel(e.rowCount, "returned")
          : ""
      : e.state === "rejected"
        ? e.reason?.trim() || "declined"
        : e.state === "failed"
          ? e.error?.trim() || "query failed"
          : e.state === "cancelled"
            ? CANCELLED_NOTE
            : e.state;
  const counted = e.state === "approved" && (e.rowCount != null || e.affectedRows != null);
  return {
    id: e.id,
    verdict: e.verdict,
    status,
    note,
    sql: e.sql,
    resolvedAt: e.decidedAt ?? e.createdAt,
    connection,
    session: {
      sessionId: e.sessionId,
      harness: e.harness,
      harnessVersion: null,
      project: e.project,
      sessionLabel: e.sessionLabel,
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
    ...(e.state === "rejected" && e.reason?.trim() ? { sent: e.reason.trim() } : {}),
    ...(e.state === "rejected" && e.declinedBy === "human" && e.reasonTyped && e.reason?.trim()
      ? { reason: e.reason.trim() }
      : {}),
    ...(e.state === "rejected" && e.declinedBy ? { declinedBy: e.declinedBy } : {}),
    ...(e.state === "rejected" && e.declinedBy === "load" ? { autoDenied: true } : {}),
    ...(e.kept ? { kept: true } : {}),
    ...(e.heavy === true ? { heavy: true } : {}),
    // A withdrawn automatic reservation can remain on a record that never ran.
    approval:
      e.approval?.source === "automatic" && status !== "approved" && status !== "failed"
        ? undefined
        : e.approval,
    evaluation: e.evaluation,
    autoHold: e.autoHold,
  };
}

// One chip per agent in the strip: presence, harness, project and whether it is active. What
// waits for a decision is the queue's to say, with its own count.
export function agentChipHtml(s: SessionRoster, p: Presence): string {
  const name = escapeHtml(s.project?.trim() || s.harness?.trim() || s.sessionId);
  const meta =
    p === "active"
      ? "active"
      : p === "idle"
        ? `idle <span class="rage" data-age="${s.lastActive}">${relAge(s.lastActive)}</span>`
        : `left <span class="rage" data-age="${s.leftAt ?? s.lastSeen}">${relAge(s.leftAt ?? s.lastSeen)}</span>`;
  const task = s.sessionLabel?.trim();
  return `<span class="agent-chip" data-presence="${p}"${task ? ` title="${escapeHtml(capitalize(task))}"` : ""}><span class="presence-dot"></span><span class="harness-badge">${harnessIcon(s.harness?.trim() || null)}</span><span class="ac-name">${name}</span><span class="ac-meta">${meta}</span></span>`;
}

export function agentsEmptyHtml(): string {
  return `<div class="agents-empty"><span class="ae-marks" aria-hidden="true"><span class="ae-tile">${harnessIcon("claude")}</span><span class="ae-tile">${harnessIcon("codex")}</span><span class="ae-tile">${harnessIcon("opencode")}</span></span><span class="ae-text"><span class="ae-title">No agent connected</span><span class="ae-sub">An agent shows up here once it calls the Gatekeeper MCP server.</span></span></div>`;
}

// The strip shows the chips that fit on one line; the rest fold into "+N more", which opens
// the full roster. The app measures and sets the hidden chips after each render.
export function agentsStripHtml(rows: { s: SessionRoster; p: Presence }[], live: number): string {
  if (!rows.length) {
    return `<span class="strip-label">Agents</span>${agentsEmptyHtml()}`;
  }
  return `<span class="strip-label">Agents<span class="strip-n">${live}</span></span>
    <div class="chips">${rows.map(({ s, p }) => agentChipHtml(s, p)).join("")}</div>
    <span class="more-wrap">
      <button class="agent-chip more" type="button" data-agents-more aria-haspopup="true" aria-expanded="false" aria-controls="agentsPop" hidden></button>
      <div class="agents-pop" id="agentsPop" role="region" aria-label="Connected agents" hidden><div class="pop-head">Connected agents</div><div class="roster-list">${rows.map(({ s, p }) => rosterRow(s, p)).join("")}</div></div>
    </span>`;
}

function connTag(connection: string | ConnectionName, trailing = false): string {
  return connection
    ? mention(
        typeof connection === "string" ? { name: connection } : connection,
        trailing ? " " : "",
      )
    : ` this connection${trailing ? " " : ""}`;
}

// An empty list is one composition on the header's honeycomb; its group heads arrive with the
// first row. With decisions below it, an empty Pending approval keeps its head over a smaller one.
export function emptyListHtml(
  list: "queue" | "pending" | "audit",
  connection: ConnectionName | string,
  illustration?: (icon: string) => string,
): string {
  const [icon, title, sub] =
    list === "audit"
      ? [
          historyIcon,
          "Audit Trail is empty",
          `Every decision on${connTag(connection, true)}is kept here.`,
        ]
      : [clockIcon, "Queue is empty", "Proposals waiting for your review<br>show up here."];
  return `<div class="em-hive-wrap${list === "pending" ? " compact" : ""}">
      ${illustration ? illustration(icon) : `<div class="em-hive" aria-hidden="true"><span class="hx a"></span><span class="hx b"></span><span class="hx c">${icon}</span><span class="hx d"></span><span class="hx e"></span></div>`}
      <div class="em-center"><b>${title}</b><span>${sub}</span></div>
    </div>`;
}

export function stepsHtml(title: string, steps: [string, string, string][], foot = ""): string {
  const items = steps
    .map(
      ([icon, head, rest]) =>
        `<li><span class="em-tile">${icon}</span><span><b>${head}</b> ${rest}</span></li>`,
    )
    .join("");
  return `<div class="em-steps"><div class="em-steps-title">${title}</div><ol>${items}</ol>${foot}</div>`;
}

function agentsLine(agents: number, active: boolean): string {
  const text = agents
    ? `${agents} ${agents === 1 ? "agent" : "agents"} connected`
    : "No agent connected";
  return `<span class="em-agents${agents ? " on" : ""}${active ? " active" : ""}"><span class="em-dot"></span>${text}</span>`;
}

export interface PaneEmptyContext {
  // Agents the roster shows as there (active or idle), and whether one of them is active.
  agents: number;
  active: boolean;
  // The Audit Trail loaded and holds no decision for this connection.
  auditEmpty: boolean;
  connection: ConnectionName | string;
  illustration?: string;
}

// What the right pane shows with nothing selected. With no agent, how a first proposal travels;
// with no decision yet in the Audit Trail, what it will keep.
export function paneEmptyHtml(
  waiting: number,
  tab: "queue" | "audit",
  ctx: PaneEmptyContext,
): string {
  if (tab === "audit") {
    return ctx.auditEmpty
      ? stepsHtml(`What the Audit Trail keeps for${connTag(ctx.connection)}`, [
          [messageIcon, "What was asked", "the SQL, the agent's intent and its session."],
          [checkIcon, "Who decided", "you or Auto mode, and when."],
          [
            historyIcon,
            "How it ended",
            "completed, declined, failed, cancelled or expired, with the rows it returned.",
          ],
        ])
      : `<div class="pane-empty">${ctx.illustration ?? ""}<span class="pe-title">Select an entry</span><span class="pe-sub">Its query, its outcome and who asked appear here.</span></div>`;
  }
  if (waiting) {
    const what = waiting === 1 ? "1 proposal waits for you" : `${waiting} proposals wait for you`;
    return `<div class="pane-empty">${ctx.illustration ?? ""}<span class="pe-title">${what}</span><span class="pe-sub">Select one on the left to review it.</span></div>`;
  }
  if (!ctx.agents) {
    return stepsHtml(
      "Nothing to review yet",
      [
        [
          botIcon,
          "An agent proposes SQL",
          "through the Gatekeeper MCP server it is configured with.",
        ],
        [checkIcon, "You review it here", "then approve it, ask for changes, or decline it."],
        [
          terminalIcon,
          "Beekeeper runs it",
          `on${connTag(ctx.connection, true)}and the result goes back to the agent.`,
        ],
      ],
      agentsLine(0, false),
    );
  }
  return `<div class="waiting em-waiting"><span class="waiting-mark" aria-hidden="true"></span><span>Waiting for a query proposal</span>${agentsLine(ctx.agents, ctx.active)}</div>`;
}
