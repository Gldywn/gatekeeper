import type { RiskClass } from "../../../sql/src/classify";
import { countsRows, statementReceipt } from "../../../sql/src/inspect";
import { parseStopNote } from "../../../sql/src/stop";
import { canEncrypt } from "../archive-availability";
import { capitalize, escapeHtml, escapeName, formatCount, sessionDisplayName } from "../html";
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
import { approvalHtml } from "./auto";
import { mention } from "./connection";
import { flyoutMenu } from "./controls";
import { recordedClass } from "./inbox";
import { accessMatrix, heavyBadge, requestTitle, riskBadge, sqlBlockHtml } from "./queue";

// An agent cancellation is stored as an expiry; this note is what tells the two apart.
export const CANCELLED_NOTE = "cancelled by the agent";
// The rows ran but the broker never took the result; and the error the server's sweep records
// when an execution lease lapses with no outcome. Both leave the outcome unconfirmed.
export const NOT_DELIVERED_NOTE = "result not delivered";
export const EXECUTION_UNKNOWN = "execution_unknown";
export const NO_ENCRYPTION =
  "This version of Beekeeper gives plugins no encryption, so rows can be neither kept nor opened here. Update Beekeeper to 6.2 or later.";

// Which list a decided request was opened from: the Queue's Recently resolved says when it was
// resolved, the Audit Trail when it was recorded.
export type DetailSource = "hist" | "audit";
type Parts = (items: string[], kind?: "meta" | "dt-sub") => string;

// The decided request, result first: what happened and who decided, what the query did (and
// its rows, once opened), then what was asked, folded, as the pending card showed it.
export function detailHtml(
  item: HistItem,
  source: DetailSource,
  databaseType: string,
  requestOpen = false,
  loadingRows = false,
  messages?: { unknown: string; missing: string; sentCount?: number | null; parts?: Parts },
): string {
  const cls = recordedClass(item, databaseType);
  return `
      <div class="detail-flat ${cls === "read" ? "" : cls}">
        ${statusHtml(item, source, messages?.unknown, messages?.parts)}${resultHtml(item, databaseType, cls, loadingRows, messages?.missing, messages?.sentCount)}
        ${requestFoldHtml(item, requestOpen, databaseType)}
        <div class="rq-body" id="detail-rq"${requestOpen ? "" : " hidden"}>${requestHtml(item, databaseType, cls, messages?.parts)}</div>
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

function outcome(item: HistItem, unknown?: string): Outcome {
  const approver =
    item.approval?.source === "automatic"
      ? "Approved automatically"
      : item.approval?.source === "human"
        ? "Approved by you"
        : "Approver not recorded";
  if (item.status === "approved") {
    return { cls: "ok", icon: checkIcon, label: "Completed", attr: approver };
  }
  if (item.status === "rejected" && item.declinedBy === "gate") {
    return {
      cls: "mut",
      icon: xCircleIcon,
      label: "Not run",
      attr: "",
      message: { text: item.sent ?? item.reason ?? "Execution was blocked." },
    };
  }
  if (item.status === "rejected" && item.autoDenied) {
    return {
      cls: "no",
      icon: xCircleIcon,
      label: "Declined",
      attr: "Declined by the load check",
      message: item.sent ? { text: item.sent } : undefined,
    };
  }
  if (item.status === "rejected") {
    // The words the person typed, when the record says there were some.
    const typed = item.reason ?? "";
    // Only a decline recorded as a person's names its author and can read as your words: an
    // unmarked one may be the gate's own, with the gate's own sentence as its reason.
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
    const note = item.note?.trim() || "The query failed at execution.";
    if (item.note === EXECUTION_UNKNOWN) {
      return failed("Execution outcome unknown", approver, {
        text:
          unknown ??
          "The execution lease expired before the outcome was recorded. The query may have changed data.",
      });
    }
    if (item.outcome === NOT_DELIVERED_NOTE) {
      return failed("Result delivery unconfirmed", approver, {
        text: "The database returned successfully. Delivery to the server could not be confirmed.",
      });
    }
    if (item.outcome === "lease lost") {
      return {
        cls: "mut",
        icon: xCircleIcon,
        label: "Not run",
        attr: approver,
        message: { text: "Execution could not be authorized." },
      };
    }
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

function statusHtml(item: HistItem, source: DetailSource, unknown?: string, parts?: Parts): string {
  const o = outcome(item, unknown);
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
  // An auto-denied request's attribution already names the load check.
  const heavy =
    item.heavy && !item.autoDenied
      ? `<div class="dt-sub dt-heavy">${gaugeIcon}<span>Flagged heavy by the load check</span></div>`
      : "";
  return `<div class="dt-status ${o.cls}"><span class="dt-st">${o.icon}${o.label}</span></div>${parts ? parts(sub, "dt-sub") : `<div class="dt-sub">${sub.join(" &middot; ")}</div>`}${heavy}${o.line ? `<div class="dt-sub">${escapeHtml(o.line)}</div>` : ""}${message}`;
}

const rowsHtml = (n: number) => `<b>${formatCount(n)}</b> ${n === 1 ? "row" : "rows"}`;

// The result block alone, for rows that arrive after the detail is on screen.
export function detailResultHtml(item: HistItem, databaseType: string): string {
  return resultHtml(item, databaseType, recordedClass(item, databaseType), false);
}

// One receipt for reads and writes alike. DDL reports a conventional zero that measures
// nothing, and a write's empty result set says nothing either: neither is counted.
function resultHtml(
  item: HistItem,
  databaseType: string,
  cls: RiskClass,
  loading: boolean,
  missing?: string,
  sentCount?: number | null,
): string {
  if (item.status !== "approved") {
    return "";
  }
  const receipt = statementReceipt(item.sql, databaseType);
  const head = receipt?.op
    ? `<code class="kw">${receipt.op}</code>${receipt.tables.length ? " on " : ""}${receipt.tables.map((t) => `<code class="name">${escapeName(t)}</code>`).join(", ")} completed`
    : "Query completed";
  const r = item.result;
  const parts: string[] = [];
  if (
    r?.affectedRows != null &&
    (item.verdict !== undefined || countsRows(item.sql, databaseType))
  ) {
    parts.push(`<b>affecting</b> ${rowsHtml(r.affectedRows)}`);
  }
  if (
    r?.rowCount != null &&
    (cls === "read" || r.rowCount > 0 || (item.verdict !== undefined && r.affectedRows != null))
  ) {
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
  // Whatever kept them from showing (decided before rows were kept, a key this Beekeeper no
  // longer has, a failed read), one sentence: the reader can do nothing different about any.
  // A Beekeeper without Web Crypto is the exception, which updating it fixes.
  const body = rows
    ? resultGrid()
    : loading
      ? resultGrid(true)
      : owed
        ? `<p class="dt-fact dt-quiet">${missing !== undefined ? escapeHtml(missing) : canEncrypt() ? "These rows are not available." : NO_ENCRYPTION}</p>`
        : "";
  // The kept result is what the agent was sent, so a cut says how many rows that was.
  const sent = sentCount ?? rows;
  const cap = cutByHost
    ? `<p class="dt-fact dt-quiet">${sent ? `Only the first ${formatCount(sent)} rows were sent to the agent.` : "No rows were sent to the agent."} The total is unknown.</p>`
    : r?.truncated && sentCount === 0
      ? '<p class="dt-fact dt-quiet">No rows were sent to the agent.</p>'
      : sent && r?.truncated
        ? `<p class="dt-fact dt-quiet">Only the first ${formatCount(sent)} rows were sent to the agent${sentCount === undefined ? " to avoid context pollution" : ""}.</p>`
        : "";
  return `<div class="dt-result">${line}${cap}${body}</div>`;
}

// The rows: Copy, Export and Enlarge left, Tabulator's pager mounted right (views/detail.ts), the
// position written beside it; no footer under the grid. While they load, the same frame with its
// tools inert and a few breathing bars, so nothing moves when the grid arrives.
function resultGrid(loading = false): string {
  const copy = flyoutMenu(
    "copy",
    "result",
    `<span class="flyout-ico" data-flyout-ico>${copyIcon}</span>`,
    "Copy",
    [{ fmt: "md", icon: markdownIcon, name: "Markdown" }],
  );
  const exportMenu = flyoutMenu("export", "result", downloadIcon, "Export", [
    { fmt: "csv", icon: tableIcon, name: "CSV" },
    { fmt: "json", icon: jsonIcon, name: "JSON" },
  ]);
  const enlarge = `<button class="flyout res-zoom" type="button" data-result-zoom aria-label="Enlarge the results" title="Enlarge">${maximizeIcon}</button>`;
  if (loading) {
    return `<div class="res loading" id="detail-grid" aria-busy="true"><div class="res-bar"><span class="res-tools" inert>${copy}${exportMenu}${enlarge}</span></div><div class="res-skel" role="status" aria-label="Loading rows"><i></i><i></i><i></i></div></div>`;
  }
  return `<div class="res" id="detail-grid"><div class="res-bar"><span class="res-tools">${copy}${exportMenu}${enlarge}</span><span class="res-pg"><span class="res-count" data-grid-count></span><span class="res-pager" data-grid-pager></span></span></div><div class="gk-grid" data-result-grid></div></div>`;
}

// The held rows over the whole tab: the request named as in its fold, the Queue's own count while
// its tab is out of sight, then the result bar and grid moved in below (views/detail.ts).
export function resultsDialogHtml(item: HistItem, pending: number, databaseType: string): string {
  const what = requestTitle(item, databaseType);
  return `<div class="detail-card results-card" role="dialog" aria-modal="true" aria-labelledby="resultsTitle"><div class="panel-head"><span class="panel-head-ico">${tableIcon}</span><span class="panel-title" id="resultsTitle">${what}</span><button class="results-queue" type="button" data-results-queue${pending ? "" : " hidden"}>Queue<span class="n">${pending}</span></button><button class="detail-close" type="button" data-results-close aria-label="Close" title="Close">${xIcon}</button></div></div>`;
}

function requestHtml(item: HistItem, databaseType: string, cls: RiskClass, parts?: Parts): string {
  const harness = item.session?.harness?.trim() || null;
  const task = item.session?.sessionLabel?.trim();
  const meta = [
    escapeHtml(item.id),
    item.session?.sessionId ? escapeHtml(item.session.sessionId) : "",
    item.connection
      ? typeof item.connection === "string"
        ? `on ${escapeHtml(item.connection)}`
        : `on${mention(item.connection)}`
      : "",
  ].filter(Boolean);
  return `<div class="pd-who">${agentBadge(harness)}<span class="pd-name">${escapeHtml(sessionDisplayName(item.session, item.id))}</span>${task ? `<span class="pd-task" title="${escapeHtml(capitalize(task))}">${escapeHtml(capitalize(task))}</span>` : ""}</div>
        <div class="top">${riskBadge(cls)}${heavyBadge(item.heavy)}<span class="intent">${requestTitle(item, databaseType)}</span></div>
        ${parts ? parts(meta) : `<div class="meta">${meta.join(" &middot; ")}</div>`}
        <div class="cs-matrix" id="detail-cm">${accessMatrix(item.sql, databaseType, cls)}</div>
        <div class="cs-legend" id="detail-cs"></div>
        ${sqlBlockHtml(item.sql, cls === "unknown", databaseType, null, { bodyId: "detail-sqlbody" })}
        ${approvalHtml(item.approval, item.evaluation, item.autoHold)}`;
}
