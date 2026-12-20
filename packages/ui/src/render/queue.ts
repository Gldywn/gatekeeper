import { classifyQuery, type RiskClass } from "../../../sql/src/classify";
import { engineFor } from "../../../sql/src/engine";
import { layout, type Tok } from "../../../sql/src/format";
import { highlight, isolateRuns } from "../../../sql/src/highlight";
import { analyzeTableOps } from "../../../sql/src/inspect";
import { crKeepsComments } from "../../../sql/src/lex";
import type { Line, LoadResult, Segment } from "../../../sql/src/load";
import { permits, type RiskMode } from "../../../sql/src/mode";
import { visibleControls } from "../../../sql/src/sanitize";
import type { SchemaContext } from "../../../sql/src/schema";
import { capitalize, clock, escapeHtml, escapeName, escapeSql, relAge } from "../html";
import {
  checkIcon,
  clockIcon,
  copyIcon,
  gaugeIcon,
  helpCircleIcon,
  messageIcon,
  sendIcon,
  warnIcon,
  xCircleIcon,
} from "../icons";
import { SCROLL_NOTE, SQL_MORE } from "../overflow-cue";
import type { Card, CardState, RunState } from "../types";
import {
  AUTO_APPROVED,
  AUTO_LEADS,
  autoIcon,
  autoOutcome,
  heldLocally,
  NOTHING_SENT,
} from "./auto";

const WRITE_MODE_NOTE = "Write mode is required to approve this query.";
const DESTRUCTIVE_MODE_NOTE = "Destructive mode is required to approve this query.";
const CONNECTION_NOTE = "A writable connection is required to run this write.";
const MULTI_STATEMENT_NOTE = "A single, non-empty SQL statement is required.";
export const UNREAD_SENTENCE = "Gatekeeper cannot read this statement.";
const UNKNOWN_NOTE = `${UNREAD_SENTENCE} Its tables, sensitive data and load were not checked. Waiting for your review.`;

const ALERT_ICON =
  '<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.7 1 14h14L8 1.7Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6.3v3.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.7" r=".8" fill="currentColor"/></svg>';

// The armed-mode decision for one card: risk class, whether Approve is live, its
// label, and (when not) the blocked-note text. Shared with the app's deny form.
export interface CardGate {
  cls: RiskClass;
  approveEnabled: boolean;
  approveLabel: string;
  note: string;
}

function approveLabelFor(cls: RiskClass): string {
  return cls === "destructive"
    ? "Approve destructive"
    : cls === "write"
      ? "Approve write"
      : "Approve";
}

export function cardGate(
  sql: string,
  databaseType: string,
  mode: RiskMode,
  connReadOnly: boolean,
): CardGate {
  const v = classifyQuery(sql, databaseType);
  const cls = v.class;
  // An unknown statement's Approve opens the confirmation that permits it once, in every mode.
  const approvable = permits(v, mode, true);
  // A write/destructive the armed mode would allow, but the connection is definitely
  // unwritable (a read-only Beekeeper connection or a replica endpoint).
  const known = cls === "write" || cls === "destructive";
  const connBlocked = approvable && known && mode !== "read" && connReadOnly;
  let note = "";
  if (!approvable) {
    note = v.blocked
      ? MULTI_STATEMENT_NOTE
      : cls === "destructive"
        ? DESTRUCTIVE_MODE_NOTE
        : WRITE_MODE_NOTE;
  } else if (connBlocked) {
    note = CONNECTION_NOTE;
  }
  return {
    cls,
    approveEnabled: approvable && !connBlocked,
    approveLabel: approveLabelFor(cls),
    note,
  };
}

// Colour, marks and bidi runs follow the engine's own cut of the text it reads: the statement as
// sent, or the layout its scanner proved. Without a cut it can trust, the statement shows plain.
// Only an engine's own scanner may lay one out, so a value cannot change. A statement no parser
// read, or one holding a hidden character, keeps its runs but no colour: a marker's brackets would
// split the name it sits in.
export function sqlBody(
  sql: string,
  verbatim: boolean,
  databaseType: string | undefined,
  marks?: SchemaContext | null,
): string {
  const hidden = visibleControls(sql) !== sql;
  const engine = databaseType ? engineFor(databaseType) : null;
  const scan = verbatim ? null : (engine?.scan ?? null);
  // A cut refused on the text as sent refuses its layout too. Only the scanner's tokens carry its
  // kinds: only they prove a layout, and a gap between two tokens.
  const cut = engine?.lex(sql) ?? null;
  const scanned = scan !== null && cut?.some((t) => t.k !== undefined) === true;
  const toks = (scanned && !hidden ? layout(cut, scan) : null) ?? cut;
  const html = toks
    ? highlight(shownTokens(toks, scanned), marks, !(verbatim || hidden))
    : isolateRuns(escapeSql(markBlankRuns(plainCRs(visibleControls(sql), engine?.dialect))));
  // A kept CR draws nothing: a lone one (no LF next, marks aside) would join lines PostgreSQL
  // reads apart, as a -- comment ends there. CSS draws its break; SQL's own "&#13;" is escaped.
  return html.replace(/&#13;(?!(?:<[^>]*>)*\n)/g, '<span class="cr">&#13;</span>');
}

// The one SQL block of the card, the detail and the run confirm: Copy SQL takes the text as sent,
// hidden characters included. It travels as JSON, as an attribute turns U+0000 into U+FFFD.
export function sqlBlockHtml(
  sql: string,
  verbatim: boolean,
  databaseType: string | undefined,
  marks?: SchemaContext | null,
  { pre = "sql", bodyId }: { pre?: string; bodyId?: string } = {},
): string {
  const id = bodyId ? ` id="${bodyId}"` : "";
  return `<pre class="${pre}"><button class="copy-sql" type="button" data-copy-sql="${escapeHtml(JSON.stringify(sql))}" aria-label="Copy SQL">${copyIcon}</button><code class="sql-body" dir="ltr"${id}>${sqlBody(sql, verbatim, databaseType, marks)}</code></pre>`;
}

// Each token as shown: hidden characters as markers, and runs of blank lines as one marked line,
// only between tokens where the scanner proves them gaps. Without it nothing tells a value from a
// gap: every run is marked. A blank run never straddles tokens, so a token at a time is the same.
function shownTokens(toks: Tok[], gapsOnly: boolean): Tok[] {
  return toks.map((t, i) => {
    const v = visibleControls(t.t === "comment" ? commentCRs(t.v, toks[i + 1]?.v ?? "") : t.v);
    if (gapsOnly && t.t !== "ws") return { ...t, v };
    // A stand-in for each neighbouring token, so the lines a gap shares with them are not blank.
    const before = i > 0 ? "x" : "";
    const after = i < toks.length - 1 ? "x" : "";
    return {
      ...t,
      v: markBlankRuns(before + v + after).slice(before.length, after ? -1 : undefined),
    };
  });
}

// The engine reads on past a lone CR inside a comment: a break there would show the rest of the
// comment as a line that runs. It shows as its marker instead (operator decision). A CR whose LF
// opens the next token ends the line as any CRLF does.
function commentCRs(v: string, next: string): string {
  return v.replace(/\r(?!\n)/g, (cr, at: number) =>
    at === v.length - 1 && next.startsWith("\n") ? cr : "[U+000D]",
  );
}

// Without a cut, any lone CR may sit in a comment. Where the engine's comments run on past one,
// it ends nothing, so every one shows as its marker (operator decision). Elsewhere a CR may end a
// comment, and the break is the safe side.
export function plainCRs(text: string, grammar: string | undefined): string {
  return grammar && crKeepsComments(grammar) ? text.replace(/\r(?!\n)/g, "[U+000D]") : text;
}

// A request with no intent is named by its SQL on one line, its whitespace folded and cut as the
// plain preview is, with the bidi runs of the SQL block.
export function requestTitle(
  req: { intent?: string; sql: string },
  databaseType: string | undefined,
): string {
  if (req.intent) return escapeHtml(capitalize(req.intent));
  const cut = databaseType ? engineFor(databaseType).lex(req.sql) : null;
  // Space, tab, CR and LF fold to one space: every other control shows as its marker.
  const line: Tok[] = [];
  let tail = " ";
  for (const t of cut ?? [{ t: "word", v: req.sql }]) {
    let v = t.v.replace(/[ \t\n\r]+/g, " ");
    if (tail.endsWith(" ")) v = v.replace(/^ /, "");
    if (!v) continue;
    line.push({ ...t, v });
    tail = v;
  }
  const last = line[line.length - 1];
  if (last) last.v = last.v.replace(/ $/, "");
  // Cut at 140 characters, never inside a character or a hidden character's marker.
  let left = 140;
  let more = false;
  const shown: Tok[] = [];
  for (const t of line) {
    let v = "";
    for (const ch of t.v) {
      const seen = visibleControls(ch);
      more = seen.length > left;
      if (more) break;
      v += seen;
      left -= seen.length;
    }
    shown.push({ ...t, v });
    if (more) break;
  }
  const html = cut
    ? highlight(shown, null, false)
    : isolateRuns(escapeHtml(shown.map((t) => t.v).join("")));
  return `<bdi dir="ltr">${html}${more ? "..." : ""}</bdi>`;
}

// Display only: two or more blank lines in a row become one marked line, so padding cannot push
// what runs out of the visible box. A single blank line and a final line break stay as written,
// and every line keeps its own break: CRLF, LF, or a lone CR, which sqlBody shows as a break.
export function markBlankRuns(text: string): string {
  // Lines at even indexes, each followed by its break.
  const parts = text.split(/(\r\n?|\n)/);
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  let out = "";
  let blank: string[] = [];
  const flush = () => {
    const end = blank[blank.length - 1]?.replace(/^[^\r\n]*/, "");
    out += blank.length > 1 ? `[${blank.length} blank lines]${end}` : blank.join("");
    blank = [];
  };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] + (parts[i + 1] ?? "");
    if (parts[i].trim()) {
      flush();
      out += line;
    } else {
      blank.push(line);
    }
  }
  flush();
  return out;
}

// Standing, not on hover, in the same voice as Auto mode's review notes: nothing the card would
// otherwise show (class, tables, flags, load) can be told without a parse.
function unknownNote(gate: CardGate): string {
  return gate.cls === "unknown"
    ? `<div class="cs-unparsed">${warnIcon}<span>${UNKNOWN_NOTE}</span></div>`
    : "";
}

// A state, never shown: the sentence below is what a reader sees and hears. Posted as a hold
// reason it is no known diagnostic, so the server keeps "Automatic review required".
export const AUTO_EVALUATING = "Evaluating";
// Plain text: every place that shows it escapes it, since the model comes from settings.
export const evalNote = (model?: string) =>
  `Auto mode is evaluating this read with ${model || "the evaluator"}.`;

// One line that names Auto mode first and says where the read was held. Whether the query
// ever left the machine is the part a human must not guess.
function autoNote(card: Card): string {
  if (!card.autoStatus) {
    return "";
  }
  // An evaluation in flight speaks from the decision bar, where it blocks Approve.
  if (card.autoStatus === AUTO_EVALUATING) {
    return "";
  }
  if (card.autoStatus === AUTO_APPROVED) {
    return `<div class="cs-unparsed auto" role="status">${autoIcon}<span><b>Auto mode:</b> ${AUTO_LEADS.automatic}.</span></div>`;
  }
  // The hold the record will keep, its reason cut where a source name would start.
  const hold = {
    sent: Boolean(card.autoSent),
    reason: card.autoStatus.replace(/^Needs review:\s*/, ""),
    ...(card.autoFailure ? { failure: card.autoFailure } : {}),
    ...(card.autoModel ? { model: card.autoModel } : {}),
  };
  const local = heldLocally(card.evaluation, hold) ? ` ${NOTHING_SENT}` : "";
  return `<div class="cs-unparsed auto" role="status">${autoIcon}<span><b>Auto mode:</b> ${escapeHtml(autoOutcome(card.evaluation, hold))} Waiting for your review.${local}</span></div>`;
}

// Why the last human approval did not run, in its own words: never an Auto mode fact.
const EXECUTION_NOTICES: Record<string, string> = {
  "Connection or approval authority changed":
    "The connection check failed or approval authority changed before execution.",
  "Execution stopped before SQL ran. Approval authority changed":
    "Execution was stopped before the SQL ran because the connection, approval authority or approval requirements could not be confirmed.",
};
function executionNote(card: Card): string {
  if (!card.executionNotice) return "";
  const text = Object.hasOwn(EXECUTION_NOTICES, card.executionNotice)
    ? EXECUTION_NOTICES[card.executionNotice]
    : escapeHtml(card.executionNotice);
  return `<div class="cs-unparsed" role="status">${warnIcon}<span>${text}</span></div>`;
}

export function runsDirectly(cls: RiskClass, confirmWrites: boolean): boolean {
  return cls === "read" || (cls !== "unknown" && !confirmWrites);
}

// An evaluation in flight blocks Approve like a gate, its sentence above the actions, while
// Reject stays open. Shared with the app, so an action row rebuilt in place matches the card.
export function cardGateFor(
  card: Card,
  databaseType: string,
  mode: RiskMode,
  connReadOnly: boolean,
  confirmWrites = true,
): CardGate {
  const gate = cardGate(card.sql, databaseType, mode, connReadOnly);
  if (card.state !== "ready") return gate;
  if (card.autoStatus === AUTO_EVALUATING) {
    return { ...gate, approveEnabled: false, note: evalNote(card.autoModel) };
  }
  if (gate.approveEnabled && !card.endSeen && runsDirectly(gate.cls, confirmWrites)) {
    return { ...gate, approveEnabled: false, note: SCROLL_NOTE };
  }
  return gate;
}

export function cardHtml(
  card: Card,
  databaseType: string,
  denyDrafts: Map<string, string>,
  mode: RiskMode = "read",
  connReadOnly = false,
  confirmWrites = true,
): string {
  const gate = cardGateFor(card, databaseType, mode, connReadOnly, confirmWrites);
  return renderCard(card, databaseType, denyDrafts, gate, confirmWrites);
}

export function renderCard(
  card: Card,
  databaseType: string,
  denyDrafts: Map<string, string>,
  gate: CardGate,
  confirmWrites: boolean,
  parts?: (items: string[]) => string,
): string {
  const evaluating = card.state === "ready" && card.autoStatus === AUTO_EVALUATING;
  const run = card.state === "executing" ? card.run : undefined;
  let bar: string;
  if (run) {
    bar = runningActions(card.id, run);
  } else if (card.state !== "ready") {
    bar = `<div class="actions"><span class="busy"><span class="spin"></span>${busyLabel(card.state)}&hellip;</span></div>`;
  } else {
    // Measure without the note first: showing it can itself push the last line out of view.
    const held = gate.note === SCROLL_NOTE;
    const blocker = gate.note
      ? `<div class="nb-msg${evaluating ? " auto" : ""}" id="gate-${card.id}"${evaluating ? ' role="status"' : ""}${held ? " hidden" : ""}>${evaluating ? autoIcon : ALERT_ICON}<span>${escapeHtml(gate.note)}</span></div>`
      : "";
    const cue =
      held || (gate.approveEnabled && runsDirectly(gate.cls, confirmWrites))
        ? `<div class="sql-frame">${SQL_MORE}</div>`
        : "";
    bar = blocker + readyActions(card.id, gate, denyDrafts, card.expiresAt) + cue;
  }
  const sql = sqlBlockHtml(card.sql, gate.cls === "unknown", databaseType, card.schema, {
    pre: card.sqlPinned ? "sql pinned" : "sql",
    bodyId: `sqlbody-${card.id}`,
  });
  // While Auto mode evaluates, the ring the card frame used to carry runs round the SQL.
  const sqlBlock = evaluating ? `<div class="sql-ring">${sql}</div>` : sql;
  const load = { id: card.id, result: card.loadResult };
  const matrix = accessMatrix(card.sql, databaseType, gate.cls, card.schema, load);
  const meta = [escapeHtml(card.id), `Requested ${relAge(card.createdAt)}`];
  return `
      <div class="card ${cardClassFor(gate)}${run ? runClass(run) : ""}" data-card="${card.id}">
        <div class="top">
          ${riskBadge(gate.cls)}<span class="heavy-slot" id="hb-${card.id}">${heavyBadge(card.loadResult?.heavy)}</span><span class="intent">${escapeHtml(card.intent ? capitalize(card.intent) : card.id)}</span>
        </div>
        ${parts ? parts(meta) : `<div class="meta">${meta.join(" &middot; ")}</div>`}
        <div class="cs-matrix" id="cm-${card.id}">${matrix}</div>
        ${unknownNote(gate)}<div class="card-load" id="cl-${card.id}">${loadInner(load, matrix !== "")}</div><div class="cs-legend" id="cs-${card.id}">${sensitiveLegend(card.schema, card.id)}</div>
        ${sqlBlock}
        <div class="cs-auto">${autoNote(card)}</div>${executionNote(card)}<div class="dbar">${bar}</div>
      </div>`;
}

// The card's risk tokens: a write/destructive class colour, plus .blocked when the
// armed mode or the connection stops approval (reuses today's chrome).
function cardClassFor(gate: CardGate): string {
  const risk = gate.cls === "read" ? "" : gate.cls;
  const blocked = gate.approveEnabled ? "" : "blocked";
  return [risk, blocked].filter(Boolean).join(" ");
}

export const UNKNOWN_WORD = "Unknown";

// The class chip in .top: none for a read, "Write" (amber) or "Destructive" (red), matching
// the mode names, and a neutral "Unknown" where no parser read the statement.
export function riskBadge(cls: RiskClass): string {
  if (cls === "write") {
    return `<span class="risk-badge write">Write</span>`;
  }
  if (cls === "destructive") {
    return `<span class="risk-badge destructive">Destructive</span>`;
  }
  if (cls === "unknown") {
    return `<span class="risk-badge unknown">${UNKNOWN_WORD}</span>`;
  }
  return "";
}

// Which tables the statement reads, writes or deletes from, one row per table: a table both
// read and written keeps both marks. Delete only for what removes data (DELETE, DROP, TRUNCATE);
// a read's tables come from the column analysis once it lands, from the SQL text until then.
// With the pending card's load view, a table's name opens its estimated rows.
export function accessMatrix(
  sql: string,
  databaseType: string,
  cls: RiskClass,
  schema?: SchemaContext | null,
  load?: LoadView,
): string {
  if (cls === "unknown") return "";
  const ops = analyzeTableOps(sql, databaseType);
  const roles = new Map<string, Set<Role>>();
  const add = (table: string, role: Role) =>
    roles.set(table, (roles.get(table) ?? new Set()).add(role));
  if (cls !== "read") {
    const removes = ["delete", "drop", "truncate"].includes(ops?.writeOp ?? "");
    for (const t of ops?.writes ?? []) add(t, removes ? "Delete" : "Write");
    for (const t of ops?.reads ?? []) add(t, "Read");
  } else {
    for (const t of schema?.tables ?? ops?.reads ?? []) add(t, "Read");
  }
  if (!roles.size) {
    return "";
  }
  const cell = (on: boolean, role: Role) =>
    on
      ? `<td class="mk on ${role.toLowerCase()}">${checkIcon}<span class="sr-only">Yes</span></td>`
      : '<td class="mk"><span class="sr-only">No</span></td>';
  const name = (t: string, k: number) => {
    const rows = load ? estimateFor(t, load.result) : undefined;
    return rows === undefined || !load
      ? escapeName(t)
      : estimateTip(escapeName(t), t, rows, `est-${load.id}-${k}`);
  };
  const rows = [...roles]
    .map(
      ([t, set], k) =>
        `<tr><th scope="row" class="nm">${name(t, k)}</th>${ROLES.map((r) => cell(set.has(r), r)).join("")}</tr>`,
    )
    .join("");
  return `<table class="mx"><thead><tr><th scope="col">Table</th>${ROLES.map((r) => `<th scope="col">${r}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
}

type Role = "Read" | "Write" | "Delete";
const ROLES: Role[] = ["Read", "Write", "Delete"];

export const UNTRACED_NOTE =
  "Gatekeeper cannot tell every column this statement returns. The flags may be incomplete.";

// What the SQL marks among what it returns, explained once just above it: each category written
// as it is marked in the query, with how many. Nothing when there is nothing to mark.
export function sensitiveLegend(schema: SchemaContext | null | undefined, id: string): string {
  if (!schema) {
    return "";
  }
  const groups: [string, string, string[]][] = [
    ["pii", "Possible PII", schema.pii],
    ["client", "Client data", schema.client],
  ];
  const note = schema.complete
    ? ""
    : `<div class="cs-unparsed">${warnIcon}<span>${UNTRACED_NOTE}</span></div>`;
  // Each entry names its objects on hover and keyboard focus, so a reader who cannot tell the
  // colours apart, or a SELECT * whose columns the SQL never spells out, still gets the names.
  return (
    note +
    groups
      .filter(([, , items]) => items.length > 0)
      .map(
        ([k, label, items]) =>
          `<span class="lg-slot"><button class="lg ${k}" type="button" aria-describedby="lg-${k}-${id}"><span class="sw">${label}</span><span class="ct">${items.length}</span><span class="lg-hint">${helpCircleIcon}</span></button><span class="lg-pop" id="lg-${k}-${id}" role="tooltip">${items.map(escapeName).join(", ")}</span></span>`,
      )
      .join("")
  );
}

// Where an entry's names open: from the entry's own left edge, slid left only as far as the
// legend's width requires. Layout offsets, so a zoomed pane measures the same.
export function popX(entryLeft: number, legendWidth: number, popWidth: number): number {
  return Math.max(0, Math.min(entryLeft, legendWidth - popWidth));
}

// Measured each time the entry opens: the popover's width depends on the names it holds.
export function placeLegendPop(slot: Element): void {
  const legend = slot.parentElement;
  const pop = slot.querySelector<HTMLElement>(".lg-pop");
  if (!(slot instanceof HTMLElement) || !legend || !pop) {
    return;
  }
  pop.style.removeProperty("--pop-x");
  pop.style.setProperty(
    "--pop-x",
    `${popX(slot.offsetLeft, legend.clientWidth, pop.offsetWidth)}px`,
  );
  // A wrapped entry opens above its own row, not above the legend's first one.
  pop.style.setProperty("--pop-b", `${legend.clientHeight - slot.offsetTop}px`);
}

// The legend is rebuilt when an analysis lands; a reader on one of its entries stays on the
// same category, or on the first one left.
export function paintLegend(
  host: HTMLElement,
  schema: SchemaContext | null | undefined,
  id: string,
): void {
  const active = host.ownerDocument?.activeElement;
  const was = active && host.contains(active) ? active.getAttribute("aria-describedby") : null;
  host.innerHTML = sensitiveLegend(schema, id);
  if (was) {
    (
      host.querySelector<HTMLElement>(`[aria-describedby="${CSS.escape(was)}"]`) ??
      host.querySelector<HTMLElement>(".lg")
    )?.focus();
  }
}

export function readyActions(
  id: string,
  gate: CardGate,
  denyDrafts: Map<string, string>,
  expiresAt?: number,
  now = Date.now(),
): string {
  const revise = denyDrafts.has(id)
    ? denyField(id, denyDrafts.get(id) ?? "")
    : `<button class="deny-open" type="button" data-deny-open="${id}" title="Reject and ask the agent to change something">${messageIcon}Request changes</button>`;
  const tone = gate.cls === "destructive" ? " destructive" : gate.cls === "write" ? " write" : "";
  // A blocked Approve points at the reason written just above the actions.
  const described = gate.note ? ` aria-describedby="gate-${id}"` : "";
  const approve = `<button class="btn approve${tone}" type="button" data-approve="${id}"${described} ${gate.approveEnabled ? "" : "disabled"}>${gate.approveLabel}</button>`;
  // The expiry clock only means something while the proposal waits for a decision.
  const left = (expiresAt ?? now) - now;
  const due =
    expiresAt === undefined
      ? ""
      : `<span class="nb-due">Expires in <span class="${left <= 45_000 ? "lease low" : "lease"}">${clock(left)}</span></span>`;
  return `<div class="actions">
             ${approve}
             <button class="btn reject" type="button" data-reject="${id}">Reject</button>
             ${revise}${due}
           </div>`;
}

// Reject-with-a-revision: an inline field, right of Reject, whose note is the
// change the human wants; sent to the agent on Enter or the send affordance.
export function denyField(id: string, value = ""): string {
  return `<div class="deny-field">
             <input class="deny-reason" type="text" maxlength="140" data-deny-input="${id}" aria-label="What should the agent change?" placeholder="What should the agent change?" autocomplete="off" spellcheck="false" value="${escapeHtml(value)}" />
             <button class="deny-send" type="button" data-deny="${id}" aria-label="Send to the agent">${sendIcon}</button>
           </div>`;
}

const ROWS = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

// The heavy query and its estimates as the pending card shows them, keyed by the card's id.
export interface LoadView {
  id: string;
  result: LoadResult | undefined;
}

// A second assessment beside the operation's class, never instead of it: neutral, so a heavy
// read never reads as a write. The decided detail shows it too, from the recorded flag.
export function heavyBadge(heavy: boolean | undefined): string {
  return heavy ? `<span class="risk-badge heavy">${gaugeIcon}Heavy query</span>` : "";
}

// Only an estimate tied to exactly one relation: two relations the SQL writes alike (a quoted
// name with a dot) get none rather than the other's number.
function estimateFor(ref: string, result: LoadResult | undefined): number | undefined {
  const hits = result?.estimates.filter((e) => e.ref === ref) ?? [];
  return hits.length === 1 ? hits[0].rows : undefined;
}

// A table's estimated rows, on hover or keyboard focus of its name.
function estimateTip(inner: string, ref: string, rows: number, tipId: string): string {
  const count = rows === 0 ? "0" : `~${ROWS.format(rows)}`;
  return `<span class="est-tip" tabindex="0" data-ref="${escapeHtml(ref)}" aria-describedby="${tipId}">${inner}<span class="est-pop" id="${tipId}" role="tooltip">Estimated table rows <b>${count}</b></span></span>`;
}

function segmentHtml(s: Segment, view: LoadView, tipId: () => string, withTips: boolean): string {
  if (typeof s === "string") return escapeHtml(s);
  if (s.kw) return `<code class="kw">${escapeName(s.code)}</code>`;
  const name = `<code class="name">${escapeName(s.code)}</code>`;
  const rows = withTips && s.ref ? estimateFor(s.ref, view.result) : undefined;
  return rows === undefined || !s.ref ? name : estimateTip(name, s.ref, rows, tipId());
}

// Why the query is heavy, right above the SQL, one sentence per finding. What could not be
// checked is not shown: no estimate means no claim, and auto-stop is the backstop. Without a
// tables matrix, a table's name in the reason carries its estimate instead.
export function loadInner(view: LoadView, matrix: boolean): string {
  if (!view.result?.lines.length) {
    return "";
  }
  let k = 0;
  const tipId = () => `estr-${view.id}-${k++}`;
  const sentences = view.result.lines.map(
    (l: Line) => `${l.map((s) => segmentHtml(s, view, tipId, !matrix)).join("")}.`,
  );
  // The badge names the alert; the reason is only the findings, separate points when several.
  const body =
    sentences.length === 1
      ? `<p>${sentences[0]}</p>`
      : `<ul>${sentences.map((t) => `<li>${t}</li>`).join("")}</ul>`;
  return `<div class="cs-heavy" role="status">${body}</div>`;
}

export function busyLabel(state: CardState): string {
  if (state === "approving") return "Approving";
  if (state === "executing") return "Running";
  if (state === "posting") return "Returning rows";
  return "Rejecting";
}

// Past this, a run reads as long: the clock and Stop turn amber and Stop pulses.
export const LONG_RUN_MS = 45_000;

export function runClass(run: RunState, now = Date.now()): string {
  return now - run.startedAt >= LONG_RUN_MS ? " running long" : " running";
}

// Stop takes Approve's place, live from the first frame. Unavailable reads as a warning
// on the disabled button; a failed stop is an error note with the database's own text.
export function runningActions(id: string, run: RunState, now = Date.now()): string {
  const elapsed = now - run.startedAt;
  const stop = run.stop;
  const stopping = stop?.state === "pending" || stop?.state === "sent";
  const button = `<button class="btn stop" type="button" data-stop="${id}"${run.unavailable || stopping ? " disabled" : ""}><span class="sq" aria-hidden="true"></span>${stopping ? "Stopping&hellip;" : "Stop"}</button>`;
  const control = run.unavailable
    ? `<span class="approve-slot">${button}<span class="approve-pop warn" role="tooltip">${ALERT_ICON}${escapeHtml(run.unavailable)}</span></span>`
    : button;
  const limit =
    run.limitMs && !run.unavailable && !stop
      ? `<span class="autostop" title="Auto-stop is set to ${run.limitMs / 60_000} min on this connection">${clockIcon}Auto-stop in<span class="clock autostop-clock">${clock(run.limitMs - elapsed)}</span></span>`
      : "";
  const error = stop?.error
    ? `<div class="cs-unparsed stop-error" role="status">${xCircleIcon}<span class="stop-msg"><span>${stop.by === "limit" ? "Auto-stop could not be confirmed." : "Stop could not be confirmed."}</span><span class="stop-raw">${escapeHtml(stop.error)}</span></span></div>`
    : "";
  return `<div class="actions">${control}<span class="run"><span class="spin"></span>Running<span class="clock run-clock">${clock(elapsed)}</span></span>${limit}</div>${error}`;
}
