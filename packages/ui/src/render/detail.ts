import { statementReceipt } from "../../../sql/src/inspect";
import type { RiskClass } from "../../../sql/src/risk";
import { parseStopNote } from "../../../sql/src/stop";
import {
  capitalize,
  EXECUTION_UNKNOWN,
  escapeHtml,
  escapeName,
  factsLine,
  formatCount,
  sessionDisplayName,
} from "../html";
import {
  agentBadge,
  checkIcon,
  chevronDown,
  clockIcon,
  copyIcon,
  downloadIcon,
  gaugeIcon,
  jsonIcon,
  markdownIcon,
  maximizeIcon,
  tableIcon,
  xCircleIcon,
  xIcon,
} from "../icons";
import type { HistItem } from "../types";
import { mention } from "./connection";
import { flyoutMenu } from "./controls";
import { recordedClass } from "./inbox";
import { accessMatrix, heavyBadge, requestTitle, riskBadge, sqlBlockHtml } from "./queue";

// An agent cancellation is stored as an expiry; this note is what tells the two apart.
export const CANCELLED_NOTE = "cancelled by the agent";

// Which list a decided request was opened from: the Queue's Recently resolved says when it was
// resolved, the Audit Trail when it was recorded.
type DetailSource = "hist" | "audit";

// The decided request, result first: what happened and who decided, what the query did (and
// its rows, once opened), then what was asked, folded, as the pending card showed it.
export function detailHtml(
  item: HistItem,
  source: DetailSource,
  databaseType: string,
  requestOpen: boolean,
  // How many rows the agent was sent, null when the record does not say.
  sentCount: number | null,
): string {
  const cls = recordedClass(item);
  return `
      <div class="detail-flat ${cls === "read" ? "" : cls}">
        ${statusHtml(item, source)}${resultHtml(item, databaseType, cls, sentCount)}
        ${requestFoldHtml(item, requestOpen, databaseType)}
        <div class="rq-body" id="detail-rq"${requestOpen ? "" : " hidden"}>${requestHtml(item, databaseType, cls)}</div>
      </div>`;
}

// Once decided, what was asked folds under one line that names it by its intent; the whole line
// opens it. It starts closed on each item and keeps its state while that item re-renders.
function requestFoldHtml(item: HistItem, open: boolean, databaseType: string): string {
  const what = requestTitle(item, databaseType);
  return `<button class="rq-row" type="button" data-request-toggle aria-expanded="${open}" aria-controls="detail-rq"><span class="rq-chev">${chevronDown}</span><span class="rq-label">${open ? "Hide" : "Show"} request</span><span class="rq-intent">${what}</span></button>`;
}

interface Outcome {
  cls: "ok" | "no" | "fail" | "mut";
  icon: string;
  label: string;
  // Who decided: only what the record establishes.
  attr: string;
  // A fact between the status and the message (a stop request).
  line?: string;
  // The one explanation box: `err` for an execution error's raw text, `reason` for your words.
  message?: { text: string; tone?: "err" | "reason" };
}

function outcome(item: HistItem): Outcome {
  const approver =
    item.approval?.source === "automatic"
      ? "Approved automatically"
      : item.approval?.source === "human"
        ? "Approved by you"
        : "Approver not recorded";
  if (item.status === "approved") {
    return { cls: "ok", icon: checkIcon, label: "Completed", attr: approver };
  }
  if (item.status === "rejected") {
    // The words the person typed, when the record says there were some.
    const typed = item.reason ?? "";
    // Only a decline recorded as a person's names its author and can read as your words: an
    // unmarked one is the service's own refusal, with its own sentence as the reason.
    const yours = item.declinedBy === "human";
    // The box shows what the agent received: the words typed, then any load check hints.
    const said = item.sent || typed;
    return {
      cls: "no",
      icon: xCircleIcon,
      label: "Declined",
      attr: yours ? "Declined by you" : "",
      message: said
        ? { text: said, tone: yours && typed ? "reason" : undefined }
        : {
            text: yours
              ? "You declined this proposal without giving a reason."
              : "The proposal was declined.",
          },
    };
  }
  if (item.status === "failed") {
    if (item.note === EXECUTION_UNKNOWN) {
      return failed("Execution outcome unknown", approver, {
        text: "Check the database before trying again.",
      });
    }
    const note = item.note.trim() || "The query failed at execution.";
    // A stop request is one more fact, never the claimed cause of the error after it.
    const stop = parseStopNote(note);
    return {
      ...failed("Failed", approver, { text: stop ? stop.message : note, tone: "err" }),
      ...(stop ? { line: stop.stop } : {}),
    };
  }
  return item.note === CANCELLED_NOTE
    ? {
        cls: "mut",
        icon: clockIcon,
        label: "Cancelled",
        attr: "Withdrawn by the agent",
        message: { text: "The agent withdrew the proposal before execution." },
      }
    : {
        cls: "mut",
        icon: clockIcon,
        label: "Expired",
        // An approval whose execution was withdrawn can still expire: then it says who approved.
        attr: item.approval ? approver : "Not decided in time",
        message: { text: "The proposal expired before execution." },
      };
}

function failed(label: string, attr: string, message: Outcome["message"]): Outcome {
  return { cls: "fail", icon: xCircleIcon, label, attr, message };
}

function statusHtml(item: HistItem, source: DetailSource): string {
  const o = outcome(item);
  const when = `${source === "audit" ? "Recorded" : "Resolved"} ${escapeHtml(
    new Date(item.resolvedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  )}`;
  const sub = [o.attr, when].filter(Boolean);
  const message = o.message
    ? `<div class="dt-msg${o.message.tone ? ` ${o.message.tone}` : ""}"><span class="q">Message</span>${escapeHtml(o.message.text)}</div>`
    : "";
  const heavy = item.heavy
    ? `<div class="dt-sub dt-heavy">${gaugeIcon}<span>Flagged heavy by the load check</span></div>`
    : "";
  return `<div class="dt-status ${o.cls}"><span class="dt-st">${o.icon}${o.label}</span></div>${factsLine(sub, "dt-sub")}${heavy}${o.line ? `<div class="dt-sub">${escapeHtml(o.line)}</div>` : ""}${message}`;
}

const rowsHtml = (n: number) => `<b>${formatCount(n)}</b> ${n === 1 ? "row" : "rows"}`;

// One receipt for reads and writes alike. DDL reports a conventional zero that measures
// nothing, and a write's empty result set says nothing either: neither is counted.
function resultHtml(
  item: HistItem,
  databaseType: string,
  cls: RiskClass,
  sentCount: number | null,
): string {
  if (item.status !== "approved") {
    return "";
  }
  const receipt = statementReceipt(item.sql, databaseType);
  const head = receipt
    ? `<code class="kw">${receipt.op}</code>${receipt.tables.length ? " on " : ""}${receipt.tables.map((t) => `<code class="name">${escapeName(t)}</code>`).join(", ")} completed`
    : "Query completed";
  const r = item.result;
  const parts: string[] = [];
  if (r?.affectedRows != null) {
    parts.push(`<b>affecting</b> ${rowsHtml(r.affectedRows)}`);
  }
  if (r?.rowCount != null && (cls === "read" || r.rowCount > 0 || r.affectedRows != null)) {
    parts.push(`<b>returning</b> ${rowsHtml(r.rowCount)}`);
  }
  const line = `<p class="dt-fact">${head}${parts.length ? `, ${parts.join(" and ")}` : ""}.</p>`;
  const rows = r?.rows.length ?? 0;
  // The host stopped reading at its cap: its rows are all there is, even none.
  const cutByHost = r?.truncated === true && r.rowCount === null;
  // Rows that should be there: a count above zero, or a read whose count was never recorded. A
  // known zero and a write's empty result have nothing missing.
  const owed =
    sentCount != null
      ? sentCount > 0
      : !cutByHost && (Boolean(r?.rowCount) || (r?.rowCount == null && cls === "read"));
  // Whatever kept them from showing (decided before rows were kept, a lost key, a failed read),
  // one sentence: the reader can do nothing different about any.
  const body = rows
    ? RESULT_GRID
    : owed
      ? '<p class="dt-fact dt-quiet">These rows are not available.</p>'
      : "";
  // The kept result is what the agent was sent, so a cut says how many rows that was.
  const sent = sentCount ?? rows;
  const cap = cutByHost
    ? `<p class="dt-fact dt-quiet">${sent ? `Only the first ${formatCount(sent)} rows were sent to the agent.` : "No rows were sent to the agent."} The total is unknown.</p>`
    : r?.truncated && sentCount === 0
      ? '<p class="dt-fact dt-quiet">No rows were sent to the agent.</p>'
      : sent && r?.truncated
        ? `<p class="dt-fact dt-quiet">Only the first ${formatCount(sent)} rows were sent to the agent.</p>`
        : "";
  return `<div class="dt-result">${line}${cap}${body}</div>`;
}

// The rows: Copy, Export and Enlarge left, Tabulator's pager mounted right (app/src/results.ts),
// the position written beside it. No footer under the grid.
const RESULT_GRID = `<div class="res" id="detail-grid"><div class="res-bar"><span class="res-tools">${flyoutMenu(
  "copy",
  "result",
  `<span class="flyout-ico" data-flyout-ico>${copyIcon}</span>`,
  "Copy",
  [{ fmt: "md", icon: markdownIcon, name: "Markdown" }],
)}${flyoutMenu("export", "result", downloadIcon, "Export", [
  { fmt: "csv", icon: tableIcon, name: "CSV" },
  { fmt: "json", icon: jsonIcon, name: "JSON" },
])}<button class="flyout res-zoom" type="button" data-result-zoom aria-label="Enlarge the results" title="Enlarge">${maximizeIcon}</button></span><span class="res-pg"><span class="res-count" data-grid-count></span><span class="res-pager" data-grid-pager></span></span></div><div class="gk-grid" data-result-grid></div></div>`;

// The held rows over the whole window: the request named as in its fold, the Queue's own count
// while its tab is out of sight, then the result bar and grid moved in below (app/src/results.ts).
export function resultsDialogHtml(item: HistItem, pending: number, databaseType: string): string {
  const what = requestTitle(item, databaseType);
  return `<div class="detail-card results-card" role="dialog" aria-modal="true" aria-labelledby="resultsTitle"><div class="panel-head"><span class="panel-head-ico">${tableIcon}</span><span class="panel-title" id="resultsTitle">${what}</span><button class="results-queue" type="button" data-results-queue${pending ? "" : " hidden"}>Queue<span class="n">${pending}</span></button><button class="detail-close" type="button" data-results-close aria-label="Close" title="Close">${xIcon}</button></div></div>`;
}

function requestHtml(item: HistItem, databaseType: string, cls: RiskClass): string {
  const harness = item.session?.harness?.trim() || null;
  const task = item.session?.sessionLabel?.trim();
  const meta = [
    escapeHtml(item.id),
    item.session?.sessionId ? escapeHtml(item.session.sessionId) : "",
    item.connection ? `on${mention(item.connection)}` : "",
  ].filter(Boolean);
  return `<div class="pd-who">${agentBadge(harness)}<span class="pd-name">${escapeHtml(sessionDisplayName(item.session, item.id))}</span>${task ? `<span class="pd-task" title="${escapeHtml(capitalize(task))}">${escapeHtml(capitalize(task))}</span>` : ""}</div>
        <div class="top">${riskBadge(cls)}${heavyBadge(item.heavy)}<span class="intent">${requestTitle(item, databaseType)}</span></div>
        ${factsLine(meta)}
        <div class="cs-matrix" id="detail-cm">${accessMatrix(item.sql, databaseType, cls)}</div>
        ${sqlBlockHtml(item.sql, cls === "unknown", databaseType, null, { bodyId: "detail-sqlbody" })}`;
}
