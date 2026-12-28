import type { AccessMode } from "@gatekeeper/shared";
import type { RiskClass } from "../../sql/src/risk";
import { visibleControls } from "../../sql/src/sanitize";
import { clock, relAge } from "../../ui/src/html";
import { checkIcon, historyIcon, xCircleIcon } from "../../ui/src/icons";
import { overflowCue, SCROLL_NOTE } from "../../ui/src/overflow-cue";
import { decisionTime, detailHtml } from "../../ui/src/render/detail";
import {
  auditItem,
  emptyListHtml,
  groupHeadHtml,
  paneEmptyHtml,
  queueRowHtml,
  recentRowHtml,
  sessionHtml,
} from "../../ui/src/render/inbox";
import {
  AUTO_EVALUATING,
  cardGate,
  denyField,
  LONG_RUN_MS,
  renderCard,
  verdictGate,
} from "../../ui/src/render/queue";
import type { Card, HistItem } from "../../ui/src/types";
import { hasAgent, type Roster } from "./access";
import { setText } from "./appearance";
import { assessment, type TableFacts } from "./assessment";
import { openExport } from "./audit-export";
import type { conversations, Draft } from "./conversation";
import { corrected, corrections, forgetClosed } from "./corrections";
import { type Entry, historyList } from "./history";
import {
  checkingRead,
  columnSource,
  concernText,
  type Finding,
  type Hold,
  holdFinding,
  recordedFindings,
} from "./models";
import { type ConnectionMode, confirmRun, protection as connectionProtection } from "./modes";
import { canHighlight, signal, signalChoice, signalQueue, traceCheck } from "./motion";
import { bindTabs, first } from "./navigation";
import { flyout, type PermissionFinding, permissionFinding } from "./permissions";
import type { Profile } from "./profile";
import { emptyQueue, sharing, vignette } from "./queue";
import { delay, sendKey } from "./readiness";
import { positional, type Result } from "./result-row";
import { invitation } from "./usage";

const engine = "postgresql";
export type Review = Pick<
  Card,
  "id" | "session" | "sessionId" | "sql" | "createdAt" | "expiresAt" | "intent"
> & {
  reference: string;
  profileId: string;
  destinationRevision: string;
  startedAt?: number;
  // Sent with `startedAt` when Auto mode approved this run, never for a click. Both leave when
  // the read comes back to the person.
  automatic?: true;
  limitMs?: number;
  waiting?: boolean;
  facts?: TableFacts[] | null;
  decision?: Finding | null;
  // The model checking this read until its verdict. `automatic` tells whether Auto mode would
  // take this read on a verdict without concerns, which its connection alone cannot tell.
  judging?: Pick<Finding, "model" | "name"> & { automatic: boolean };
  hold?: Hold;
  permissions?: PermissionFinding;
  stop?: "pending" | "sent" | "error" | "committing";
  mode?: AccessMode;
  verdict?: RiskClass;
};
type Snapshot = {
  modes?: ConnectionMode[];
  lost?: { id: string; seconds: number | null }[];
  reviews: Review[];
  ready: string[];
  automatic?: string[];
};
export function localReviews(
  reviews: Review[],
  profile: Pick<Profile, "profileId" | "destinationRevision">,
  numbers?: Map<string, number>,
  decided?: (id: string) => unknown,
) {
  return reviews
    .filter(
      (r) =>
        r.profileId === profile.profileId &&
        r.destinationRevision === profile.destinationRevision &&
        !decided?.(r.id),
    )
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((row) =>
      numbers && row.session
        ? { ...row, session: { ...row.session, sessionNumber: numbers.get(row.sessionId) } }
        : row,
    );
}
export function reviewCard(
  card: Card,
  row?: Pick<Review, "verdict" | "mode">,
  protectedConnection: boolean | string = false,
  autoStopMinutes = 0,
) {
  const mode = row?.mode ?? "read";
  const gate = row?.verdict
    ? verdictGate({ class: row.verdict, blocked: false }, mode, !!protectedConnection)
    : cardGate(card.sql, engine, mode, !!protectedConnection);
  if (!gate.approveEnabled && typeof protectedConnection === "string")
    gate.note = protectedConnection;
  if (gate.approveEnabled) {
    gate.approveEnabled = false;
    gate.note = SCROLL_NOTE;
  }
  return renderCard(card, engine, { ...gate, autoStopMinutes });
}
function approvalMenu(
  approve: HTMLButtonElement,
  minutes: number,
  action: object,
  decide: (exempt: boolean) => void,
) {
  const more = approve.parentElement!.querySelector<HTMLButtonElement>(".approve-more");
  if (!more) return;
  const label = approve.textContent;
  const menu = flyout(
    more,
    more.ariaLabel!,
    `<button>${label} <small>${minutes} min</small></button><button>${label} without auto-stop</button>`,
  );
  menu.classList.add("approval-menu");
  const options = menu.querySelectorAll("button");
  options.forEach((button, index) => {
    const exempt = index === 1;
    button.dataset.gesture = JSON.stringify({
      ...action,
      ...(exempt && { withoutAutoStop: true }),
    });
    button.onclick = (event) => {
      if (event.detail > 1 || !menu.open || approve.disabled) return;
      menu.close();
      decide(exempt);
    };
  });
  menu.onkeydown = (e) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      options[document.activeElement === options[0] ? 1 : 0].focus();
    }
  };
  more.onkeydown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      more.click();
    }
  };
  return {
    sync() {
      more.disabled = approve.disabled;
      more.toggleAttribute("data-owned", approve.hasAttribute("data-owned"));
      const description = approve.getAttribute("aria-describedby");
      if (description) more.setAttribute("aria-describedby", description);
      else more.removeAttribute("aria-describedby");
      if (more.disabled && menu.open) menu.close();
    },
    close: () => menu.close(),
  };
}

export function nextWaiting(rows: Review[], current: Review, selected: string) {
  const i = rows.findIndex((r) => r.reference === current.reference);
  if (selected !== current.id || i < 0) return;
  return [...rows.slice(i + 1), ...rows.slice(0, i)].find(
    (r) => !r.startedAt && r.expiresAt > Date.now(),
  );
}
export function afterDecision(rows: Review[], current: Review | undefined, state?: string) {
  if (!current || (state !== "approved" && state !== "rejected")) return;
  const pending = rows.filter((r) => !r.startedAt && r.expiresAt > Date.now());
  return pending.find((r) => r.createdAt > current.createdAt) ?? pending[0];
}
type ApprovalPosition = { top: number; left: number };
// `scrolled` is how far the person scrolled in between. The bar stops at the foot of the pane, so
// it follows all of that distance, a part or none. Anything else moved by itself.
export function approvalMoved(last: ApprovalPosition, next: ApprovalPosition, scrolled: number) {
  const dy = next.top - last.top;
  return (
    Math.abs(next.left - last.left) > 1 ||
    dy < Math.min(0, -scrolled) - 1 ||
    dy > Math.max(0, -scrolled) + 1
  );
}

// What there is to read on a card before approving it, besides the statement. A check that runs,
// or that finds nothing, adds nothing.
export function toRead(
  row: Review,
  { schema, loadResult, notRun }: Pick<Card, "schema" | "loadResult" | "notRun">,
  approval: object = {},
) {
  const { reference, startedAt, hold, permissions, decision } = row;
  return new Set(
    [
      { ...approval, reference, running: !!startedAt, notRun },
      hold,
      permissions?.unresolved && "unresolved",
      ...(permissions?.hits ?? []),
      ...(loadResult?.lines ?? []),
      ...(schema?.pii ?? []).map((name) => ["pii", name]),
      ...(schema?.client ?? []).map((name) => ["client", name]),
      schema?.complete === false && "incomplete",
      decision?.concerns?.length !== 0 && decision,
    ]
      .filter(Boolean)
      .map((item) => JSON.stringify(item)),
  );
}

// `until` is known once the card is painted. A redraw then ends the same wait.
type Wait = { ms: number; until?: number };
const newWait = (): Wait => ({ ms: 800 });

// Auto-advance can put another Approve under the pointer. After the person's own decision a
// read can go at once, but one that arrived by itself can land under a click meant for Stop.
export function holdApproval(
  row: Review,
  advanced: string,
  arrived: boolean,
  resume: () => void,
  wait = newWait(),
) {
  if (row.id !== advanced || (!arrived && row.verdict === "read")) return;
  let timer: ReturnType<typeof setTimeout>;
  const frame = requestAnimationFrame(() => {
    wait.until = performance.now() + wait.ms;
    timer = setTimeout(resume, wait.ms);
  });
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}
function proposal(row: Review): Card {
  const { startedAt, stop } = row;
  return {
    ...row,
    run: startedAt
      ? {
          startedAt,
          limitMs: row.limitMs ?? 0,
          stop: stop
            ? {
                state: stop === "error" ? "idle" : stop,
                error: stop === "error" ? "Try again" : undefined,
              }
            : undefined,
        }
      : undefined,
  };
}
export function judging(row: Review, now = Date.now()) {
  return !row.startedAt && !row.decision && row.expiresAt > now ? row.judging : undefined;
}

// Only the drawing waits. Newly arrived checks share one reveal, even in a busy queue.
export function autoChecks(redraw: () => void) {
  let current = new Set<string>();
  let revealed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    update(rows: Review[]) {
      current = new Set(rows.filter((r) => judging(r)?.automatic).map((r) => r.reference));
      for (const ref of revealed) if (!current.has(ref)) revealed.delete(ref);
      if (current.size <= revealed.size) {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      // Reads can follow each other faster than the delay, and must not put it off for ever.
      timer ??= setTimeout(() => {
        timer = undefined;
        revealed = new Set(current);
        redraw();
      }, delay);
    },
    visible: (row: Review) => revealed.has(row.reference) && !!judging(row)?.automatic,
  };
}

export function setApproval(button: HTMLButtonElement, row: Review, blocked: boolean) {
  const owned = !!judging(row)?.automatic;
  button.toggleAttribute("data-owned", owned);
  const disabled = owned || blocked || Date.now() >= row.expiresAt;
  if (button.disabled !== disabled) button.disabled = disabled;
  return owned;
}

// A late inspection can land between pointerdown and click on the same proposal.
export function pendingRefresh(queue: HTMLElement, pane: HTMLElement, row?: Review) {
  const card = queue.querySelector<HTMLElement>("[data-card]:not(.running)");
  if (!row || row.startedAt || card?.dataset.card !== row.id) return;
  if (card.querySelector(".dbar button:active")) return "defer";
  const top = pane.scrollTop;
  const sqlTop = card.querySelector(".sql")?.scrollTop ?? 0;
  return {
    reference: row.reference,
    draft: card.querySelector<HTMLInputElement>("[data-deny-input]"),
    restore() {
      queue.querySelector(".card .sql")!.scrollTop = sqlTop;
      pane.scrollTop = top;
    },
  };
}

export function approvalCue(
  button: HTMLButtonElement,
  sql: HTMLElement,
  cue: HTMLElement,
  owned: boolean,
  endSeen: boolean,
  evaluation = "auto-evaluation",
) {
  const description = owned ? evaluation : endSeen ? null : cue.id;
  if (button.getAttribute("aria-describedby") === description) return;
  cue.inert = owned;
  cue.style.visibility = owned || endSeen ? "hidden" : "";
  if (description) button.setAttribute("aria-describedby", description);
  else button.removeAttribute("aria-describedby");
  if (owned || endSeen) sql.removeAttribute("aria-describedby");
  else if (!cue.hidden) sql.setAttribute("aria-describedby", cue.id);
}

// A snapshot requested before the host's reply can arrive after it. The same
// reference never goes back to Auto mode, even when the draft closes.
export function changeRequests() {
  const manual = new Set<string>();
  return {
    async takeOver(reference: string, invoke: (action: string, args: object) => Promise<unknown>) {
      const confirmed = await invoke("review", { decision: "takeOver", reference });
      // False means the run won. Anything else unconfirmed is a failure to report.
      if (typeof confirmed !== "boolean") throw Error();
      if (confirmed) manual.add(reference);
      return confirmed;
    },
    apply(rows: Review[]) {
      for (const reference of manual) {
        const row = rows.find((r) => r.reference === reference);
        if (!row || row.startedAt || row.decision) manual.delete(reference);
        else if (row.judging?.automatic) row.judging = { ...row.judging, automatic: false };
      }
    },
  };
}

export function schemaRoute(profile: Profile, snapshot: Snapshot & Roster) {
  const attempt = snapshot.routes?.find((r) => r.id === profile.profileId);
  const mode = snapshot.modes?.find((m) => m.profileId === profile.profileId);
  if (
    mode?.rejected ||
    mode?.retry !== undefined ||
    (mode && mode.destinationRevision !== profile.destinationRevision) ||
    snapshot.lost?.some((item) => item.id === profile.profileId) ||
    (attempt &&
      (attempt.revision !== profile.destinationRevision || attempt.phase.state !== "ready"))
  )
    return;
  return attempt?.attempt ?? null;
}

type Correction = Pick<
  HTMLInputElement,
  "value" | "selectionStart" | "selectionEnd" | "selectionDirection"
>;
const pending = (r: Review) => !r.startedAt && r.expiresAt > Date.now();

// A mode change replaces the approval reference, but not the request being corrected.
export function correctionDrafts() {
  const saved = new Map<string, { sql: string; draft: Correction }>();
  const key = (r: Review) =>
    JSON.stringify([r.profileId, r.destinationRevision, r.id, r.sessionId, r.createdAt]);
  const has = (r: Review) => saved.size > 0 && pending(r) && saved.get(key(r))?.sql === r.sql;
  return {
    save(row: Review, rows: Review[], input: Correction) {
      const id = key(row);
      if (!rows.some((r) => r.id === row.id && pending(r) && r.sql === row.sql && key(r) === id))
        return;
      const { value, selectionStart, selectionEnd, selectionDirection } = input;
      saved.set(id, {
        sql: row.sql,
        draft: { value, selectionStart, selectionEnd, selectionDirection },
      });
    },
    has,
    take(row: Review) {
      if (!has(row)) return;
      const id = key(row);
      const draft = saved.get(id)!.draft;
      saved.delete(id);
      return draft;
    },
    prune(reviews: Review[]) {
      if (!saved.size) return;
      const live = new Set(reviews.filter(has).map(key));
      for (const id of saved.keys()) if (!live.has(id)) saved.delete(id);
    },
  };
}

export function inbox(
  panel: HTMLElement,
  profile: Profile,
  refresh: () => void,
  drafts = new Map<string, Draft>(),
  notes = correctionDrafts(),
) {
  const find = <T extends HTMLElement = HTMLElement>(s: string) => panel.querySelector<T>(s)!;
  const list = find("#listQueue");
  const audit = find("#listAudit");
  const { activation } = profile;
  const ask = find("#listAsk");
  const askTab = find<HTMLButtonElement>('[aria-controls="listAsk"]');
  const queueTab = find<HTMLButtonElement>('[aria-controls="listQueue"]');
  const auditTab = find<HTMLButtonElement>('[aria-controls="listAudit"]');
  const frame = find("#inbox");
  const schema = find("#listSchema");
  const panes = find(".inbox-panes");
  const tabs = [
    [queueTab, list],
    [askTab, ask],
    [find<HTMLButtonElement>("#tabSchema"), schema],
    [auditTab, audit],
  ] as const;
  let view = list;
  const selections = new Map<HTMLElement, string>();
  let route: string | null | undefined;
  let connected = false,
    disconnected = false;
  let viewer: ReturnType<typeof import("./schema").viewer> | undefined;
  async function showSchema() {
    const module = await import("./schema");
    if (!live || view !== schema || !schema.isConnected || !document.hasFocus()) return;
    viewer ??= module.viewer(schema, profile);
    viewer.open(disconnected ? undefined : route);
  }
  frame.onpointerover = (event) => {
    if (!(event.target instanceof Element)) return;
    const icon = event.target.closest(".review-icon");
    const body = icon?.closest(".pane-body");
    // The two-line source label must fit inside the scrolling pane.
    if (icon && body)
      icon.classList.toggle(
        "below",
        icon.getBoundingClientRect().top - body.getBoundingClientRect().top < 55,
      );
  };
  const pane = find("#detailBody");
  const queue = find("#queue");
  const checks = autoChecks(paint);
  const changes = changeRequests();

  const detail = find("#detail");
  const empty = find(".pane-empty-host");
  let placeholder = empty.innerHTML;
  let registered = false;
  const back = find("button.pane-back");
  const close = find("button.pane-close");
  let selected = "",
    wanted = "",
    advanced = "",
    arrived = false,
    shown = "",
    marked = "",
    previous = "";
  let numbers = new Map<string, number>();
  let rows: Review[] = [],
    history: HistItem[] = [];
  let release: (() => void) | undefined;
  const trail = historyList(audit, profile, () =>
    view === audit ? selected : selected || selections.get(audit) || selections.get(list) || "",
  );
  const exportButton = find<HTMLButtonElement>("[data-export-open]");
  exportButton.onclick = () => openExport(exportButton, profile);
  let generation = 0;
  let protection: string | false = false;
  let failed: string | undefined;
  let live = true;
  let received = false;
  const invoke = (action: string, args: object) =>
    window.__TAURI__.core.invoke("shell", { action, ...args });
  const primary = cardView(queue, pane);
  type Saved = {
    restore(): void;
    items: Set<string>;
    wait?: Wait;
  };
  const retained = new Map<string, Saved>();
  const positions = new Map<HTMLElement, number>();
  let chat: ReturnType<typeof conversations> | undefined;
  async function showAsk() {
    const { conversations } = await import("./conversation");
    if (!live || ask.hidden || !panel.isConnected) return;
    chat ??= conversations(
      profile,
      ask,
      queue,
      pane,
      drafts,
      cardView,
      readResult,
      (id) => {
        showPending();
        if (id) bring(id);
      },
      (id, sharedAt) => {
        if (id && sharedAt) trail.shared(id, sharedAt);
        refresh();
      },
    );
    chat.show();
    chat.paint(rows);
  }
  function clear() {
    primary.destroy();
    generation++;
    release?.();
    release = undefined;
    queue.replaceChildren();
    detail.replaceChildren();
    if (!pane.contains(close) || !pane.contains(back)) {
      pane.prepend(close, back);
      panel.querySelector(".request-title")?.remove();
    }
    pane.scrollTop = 0;
  }
  let prompt: HTMLElement | undefined;
  let resize: ResizeObserver | undefined;
  let visible: IntersectionObserver | undefined;
  function dismiss() {
    visible?.disconnect();
    resize?.disconnect();
    prompt?.remove();
    prompt = undefined;
    empty.classList.remove("with-prompt");
    list.classList.remove("with-prompt");
  }
  function place() {
    if (!prompt) return;
    const narrow = !pane.offsetWidth;
    const parent = narrow ? list : empty;
    if (prompt.parentElement !== parent) parent.append(prompt);
    list.classList.toggle("with-prompt", narrow);
    empty.classList.toggle("with-prompt", !narrow);
  }
  function exit() {
    if (!ask.hidden) return chat?.back();
    const id = selected;
    const entry = trail.find(id);
    selected = "";
    paint();
    (
      (audit.hidden ? list : audit).querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`) ??
      find('.pane-tab[aria-selected="true"]')
    ).focus();
    if (
      view === list &&
      !rows.length &&
      entry?.state === "approved" &&
      entry.approval?.source === "human"
    ) {
      const closed = generation;
      void invoke("offerUsage", {})
        .then((offer) => {
          if (
            !offer ||
            !live ||
            generation !== closed ||
            rows.length ||
            selected ||
            view !== list ||
            !panel.isConnected
          )
            return;
          prompt = invitation(dismiss);
          resize = new ResizeObserver(place);
          resize.observe(frame);
          place();
          visible = new IntersectionObserver((entries, observer) => {
            if (!entries.some((entry) => entry.target === prompt && entry.isIntersecting)) return;
            observer.disconnect();
            void invoke("usageShown", {}).catch(() => {});
          });
          visible.observe(prompt);
        })
        .catch(() => {});
    }
  }
  back.onclick = close.onclick = exit;
  function showPending() {
    wanted = "";
    selections.delete(list);
    tab(queueTab);
    if (selected) {
      primary.remember(rows.find((r) => r.id === selected));
      selected = "";
      paint();
    }
  }
  function tab(target: HTMLButtonElement, focus = true) {
    if (focus) target.focus({ preventScroll: true });
    if (target.getAttribute("aria-selected") === "true") return;
    dismiss();
    if (view === ask) chat?.hide();
    if (view === schema) viewer?.hide();
    if (view === list) primary.remember(rows.find((r) => r.id === selected));
    if (selected) positions.set(view, pane.scrollTop);
    selections.set(view, selected);
    clear();
    shown = "";
    frame.dataset.show = "list";
    close.hidden = true;
    detail.hidden = true;
    empty.hidden = target === askTab;
    queue.hidden = target !== askTab;
    for (const [button, body] of tabs) {
      body.hidden = button !== target;
      if (!body.hidden) view = body;
      button.setAttribute("aria-selected", String(!body.hidden));
      button.dataset.gesture = body.hidden ? "open" : "active";
      button.tabIndex = body.hidden ? -1 : 0;
    }
    panes.hidden = view === schema;
    const saved = selections.get(view);
    selected =
      saved &&
      (trail.find(saved) || (view === list && rows.some((r) => r.id === saved && !r.waiting)))
        ? saved
        : "";
    wanted = previous = "";
    if (view === ask) {
      pane.before(back);
      void showAsk();
    } else if (view === schema) {
      disconnected = false;
      void showSchema();
    }
    paint(positions.get(view));
  }
  const unbind = bindTabs(find(".pane-tabs"), (button, activate) => {
    if (activate && button === queueTab && view === list) showPending();
    else tab(button);
  });
  // Update every clock in the same frame, independently of polling and approval checks.
  function tick() {
    const now = Date.now();
    for (const r of rows) {
      const elapsed = r.startedAt ? now - r.startedAt : r.expiresAt - now;
      const value = clock(elapsed);
      setText(list.querySelector(`[data-row="${CSS.escape(r.id)}"] .ix-side`), value);
      const card = queue.querySelector(`[data-card="${CSS.escape(r.id)}"]`);
      if (!card) continue;
      setText(card.querySelector(".lease,.run-clock"), value);
      if (r.limitMs) setText(card.querySelector(".autostop-clock"), clock(r.limitMs - elapsed));
    }
  }
  let ticker: ReturnType<typeof setInterval> | undefined;
  function paint(scroll = 0) {
    exportButton.hidden = view !== audit || trail.empty() || trail.unavailable();
    exportButton.parentElement!.hidden = exportButton.hidden;
    if (prompt && (rows.length || selected || view !== list)) dismiss();
    const pending = rows.filter((r) => !r.startedAt).length;
    setText(find("#queueCount"), pending ? String(pending) : "");
    queueTab.ariaLabel = pending ? `Queue ${pending} pending` : "Queue";
    const badge = find("[data-results-queue]");
    if (badge) {
      badge.hidden = !pending;
      setText(badge.querySelector(".n"), String(pending));
    }
    const key = JSON.stringify([
      rows.map((r) => [
        r.reference,
        r.session?.sessionLabel,
        r.startedAt,
        r.waiting,
        checks.visible(r) && r.judging?.name,
      ]),
      history.map((h) => [h.id, h.session?.sessionLabel]),
      trail.labelRevision,
      [...numbers],
      trail.unavailable(),
      trail.empty(),
    ]);
    if (previous !== key) {
      previous = key;
      trail.paint();
      const focus = list.contains(document.activeElement)
        ? (document.activeElement as HTMLElement)?.dataset.row
        : null;
      const open = rows
        .map((r) => {
          const card = proposal(r);
          if (checks.visible(r)) {
            card.autoStatus = AUTO_EVALUATING;
            card.autoModel = r.judging?.name;
          }
          return queueRowHtml(card, r.verdict ?? "read", selected === r.id);
        })
        .join("");
      const recent = history.map((item) => recentRowHtml(item, selected === item.id)).join("");
      list.innerHTML =
        open || recent
          ? groupHeadHtml("Pending approval", pending, pending > 0) +
            (open || emptyListHtml("pending", vignette)) +
            (recent ? groupHeadHtml("Recently resolved", 0) + recent : "")
          : emptyListHtml("queue", vignette);
      for (const row of rows) {
        if (row.waiting)
          list
            .querySelector<HTMLButtonElement>(`[data-row="${CSS.escape(row.id)}"]`)
            ?.setAttribute("disabled", "");
      }
      if (focus)
        list
          .querySelector<HTMLElement>(`[data-row="${CSS.escape(focus)}"]`)
          ?.focus({ preventScroll: true });
    }
    if (marked !== selected) {
      marked = selected;
      for (const row of panel.querySelectorAll('[data-row][aria-current="true"]'))
        row.setAttribute("aria-current", "false");
      for (const row of panel.querySelectorAll(`[data-row="${CSS.escape(selected)}"]`))
        row.setAttribute("aria-current", "true");
    }
    for (const age of list.querySelectorAll<HTMLElement>("[data-age]"))
      setText(age, relAge(Number(age.dataset.age)));
    const now = Date.now();
    for (const r of rows) {
      const button = list.querySelector<HTMLElement>(`[data-row="${CSS.escape(r.id)}"]`);
      const wait = button?.querySelector(".checking-read");
      const current = judging(r, now);
      if (!current || current.automatic) wait?.remove();
      else if (!wait)
        button?.querySelector(".ix-mark")?.insertAdjacentHTML("beforeend", checkingRead);
    }
    if (view === schema) return;
    if (view === ask) {
      chat?.paint(rows);
      return;
    }
    const row = rows.find((r) => r.id === selected && !r.waiting);
    const entry = trail.find(selected);
    // The current database name may be wrong for a decision from before an edit.
    const item = entry && auditItem(entry, entry.previousDestination ? null : profile);
    const next = row ? `review-${row.id}` : (item?.id ?? "");
    empty.hidden = !!next;
    if (!next && !prompt) {
      const waiting =
        view === list
          ? emptyQueue(rows, !!history.length, registered || !!panel.querySelector(".agent-chip"))
          : trail.unavailable()
            ? ""
            : trail.empty()
              ? paneEmptyHtml(
                  vignette(historyIcon),
                  "Review past queries",
                  "Each entry shows the request, the decision and the outcome.",
                )
              : paneEmptyHtml(vignette(historyIcon), "Select an entry");
      if (placeholder !== waiting) {
        placeholder = waiting;
        empty.innerHTML = waiting;
      }
    }
    if (prompt) place();
    if (next !== shown) {
      const completed = item && queue.querySelector<HTMLElement>(".card")?.dataset.card === item.id;
      shown = next;
      clear();
      close.hidden = !next;
      frame.dataset.show = next ? "detail" : "list";
      detail.hidden = !item;
      queue.hidden = !row;
      if (item && entry && !row) void showResult(item, entry, !!completed, scroll);
    }
    if (row) primary.update(row);
    else if (item) updateName(detail, item);
  }
  function updateName(pane: HTMLElement, item: Review | HistItem) {
    // The accessible name of the mark depends on the adjacent text. Keep the
    // controls, draft, SQL selection and result grid intact when either changes.
    const name = pane.querySelector<HTMLElement>(".pd-name");
    const session = item.session;
    const label = session?.sessionLabel?.trim() || session?.project;
    if (name && label && session) {
      const text = visibleControls(label);
      const number = session?.sessionNumber;
      if (
        name.firstChild?.textContent !== text ||
        name.querySelector(".session-number")?.textContent !== (number ? ` #${number}` : undefined)
      ) {
        name.parentElement?.querySelector(".harness-badge")?.remove();
        name.outerHTML = sessionHtml(
          session,
          session.sessionId,
          "reference" in item ? "approval" : "pd-name",
        );
      }
    }
  }
  list.onclick = audit.onclick = (event) => {
    if (!(event.target instanceof Element)) return;
    const id = event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
    if (!id || rows.some((r) => r.id === id && r.waiting)) return;
    const chosen = selected !== id && view === list;
    // A click on the row already open does not end the hold on its Approve.
    if (selected !== id) arrived = false;
    selected = id;
    wanted = "";
    paint();
    if (chosen && rows.some((r) => r.id === id && canHighlight(r, failed)))
      signalChoice(list, event);
    if (back.offsetWidth) back.focus();
    else
      (audit.hidden ? list : audit)
        .querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)
        ?.focus();
  };
  // Opens a request the person did not pick in the list. `holdApproval` guards its Approve.
  function bring(id: string, alone = true, follow = true) {
    advanced = id;
    arrived = alone;
    selected = id;
    paint();
    if (!follow || document.querySelector("dialog[open]")) return;
    if (back.offsetWidth) back.focus();
    else list.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus();
  }
  function advance(next: Review | undefined, alone: boolean) {
    if (!next || view !== list || frame.dataset.show !== "detail" || frame.closest("[inert]"))
      return false;
    const focus = document.activeElement;
    const follow =
      focus === document.body ||
      pane.contains(focus) ||
      (focus as HTMLElement | null)?.dataset.row === selected;
    bring(next.id, alone, follow);
    return true;
  }
  function cardView(queue: HTMLElement, pane: HTMLElement, statement?: (sql: HTMLElement) => void) {
    const inline = !!statement;
    const outer = inline ? (pane.closest<HTMLElement>("#detailBody") ?? undefined) : undefined;
    let place: ((scrolled: number) => void) | undefined;
    let hold: (() => void) | undefined;
    // What the person had in front of them, for a redraw not to ask for it again.
    type Shown = {
      card: Card;
      items: Set<string>;
      note?: boolean;
      at?: ApprovalPosition;
      wait?: Wait;
    };
    let current: Shown | undefined;
    const find = <T extends HTMLElement = HTMLElement>(s: string) => queue.querySelector<T>(s)!;
    let selected = "",
      shown = "",
      modelHtml = "";
    let generation = 0;
    let release: (() => void) | undefined;
    let confirmation: HTMLDialogElement | undefined;
    let openDraft: (() => void) | undefined;
    let updateApproval: ((current: Review, drawn: boolean) => void) | undefined;
    function destroy() {
      generation++;
      shown = "";
      release?.();
      hold?.();
      release = openDraft = updateApproval = confirmation = place = hold = current = undefined;
      queue.replaceChildren();
    }
    function update(row: Review) {
      selected = row.id;
      const next = JSON.stringify([
        row.reference,
        protection,
        row.startedAt,
        row.automatic,
        row.limitMs,
        row.stop,
        row.facts !== undefined,
        row.hold,
        row.permissions,
        profile.settings,
      ]);
      const evaluation = inline ? `auto-evaluation-${row.id}` : "auto-evaluation";
      const now = Date.now();
      const check = judging(row, now);
      const evaluating = checks.visible(row);
      const running = !!(row?.startedAt && row.automatic);
      const beat = evaluating ? "judging" : running ? "approved" : undefined;
      const finding = concernText(row.decision, check, beat, evaluation);
      const restore = !inline && !row.startedAt ? retained.get(row.reference) : undefined;
      const keep = next !== shown ? pendingRefresh(queue, pane, row) : undefined;
      const redraw = next !== shown && keep !== "defer";
      const approved =
        running &&
        queue.querySelector<HTMLElement>('[data-beat="judging"]')?.dataset.card === row.id;
      if (redraw) {
        // Refresh late findings without taking focus or losing a change request.
        const focused = keep?.draft === document.activeElement;
        const focus = document.activeElement?.matches("[data-approve]") ?? false;
        const before = current && {
          ...current,
          folded: inline && find(".card .sql").hidden,
          held: !!hold,
          focused: focus && queue.contains(document.activeElement),
        };
        destroy();
        shown = next;
        showCard(row, notes.take(row), focused, finding, evaluation, before, restore);
        if (restore) retained.delete(row.reference);
        if (!restore) keep?.restore();
      }
      updateName(queue, row);
      if (redraw || finding !== modelHtml) {
        // The verdict must not replace the SQL selection, a draft or the focused action.
        const card = find(".card");
        const note = find('.cs-auto[role="status"]');
        if (!redraw) note.innerHTML = finding;
        if (beat) card.dataset.beat = beat;
        else delete card.dataset.beat;
        if (approved) signal(note.querySelector(".auto-signal"), "settle");
        if (evaluating && !card.querySelector(".sql-trace"))
          card
            .querySelector(".sql")!
            .insertAdjacentHTML("beforeend", '<span class="sql-trace" aria-hidden="true"></span>');
        if (!evaluating) card.querySelector(".sql-trace")?.remove();
      }
      // What a press keeps off the card is not read yet.
      updateApproval?.(row, keep !== "defer");
      modelHtml = finding;
      if (row.startedAt)
        queue.querySelector(".card")?.classList.toggle("long", now - row.startedAt >= LONG_RUN_MS);
      else if (row.expiresAt <= now) {
        queue.querySelector("[data-approve]")?.setAttribute("disabled", "");
        confirmation?.close();
      }
    }
    function showCard(
      row: Review,
      draft: Correction | undefined,
      focused: boolean,
      finding: string,
      evaluation: string,
      before?: Shown & { held: boolean; focused: boolean; folded: boolean },
      restored?: Saved,
    ) {
      const opening = generation;
      const card = proposal(row);
      if (failed === row.reference) card.notRun = true;
      Object.assign(card, assessment(card.sql, row.facts));
      const minutes = profile.settings.autoStopMinutes ?? 0;
      const same = before?.card.id === row.id && before.card.sql === row.sql ? before : undefined;
      card.sqlPinned = same?.card.sqlPinned;
      const items = (latest: Review) => toRead(latest, card, { protection, minutes });
      const display: Shown = { ...same, card, items: same?.items ?? restored?.items ?? items(row) };
      current = display;
      queue.innerHTML = `<div class="pd-who">${sessionHtml(card.session, card.sessionId, "approval")}</div>${reviewCard(card, row, protection, minutes)}`;
      if (!inline) find(".pd-who").append(close);
      const sql = find(".card .sql");
      if (statement) {
        sql.hidden = !!same?.folded;
        statement(sql);
      }
      const note = find(".cs-auto");
      const legend = find(".cs-legend");
      // Adjust corrects a mark the person can see, or one they have just changed.
      const marked =
        legend.childElementCount ||
        row.permissions?.hits.some((hit) => hit.property !== "always_ask") ||
        corrected(row.reference);
      const columns =
        marked && row.verdict === "read" && !row.startedAt && !row.permissions?.unresolved
          ? row.permissions?.columns
          : undefined;
      if (legend.childElementCount || columns?.length)
        legend.insertAdjacentHTML("afterbegin", columnSource);
      const correcting = columns?.length
        ? corrections(legend, card, profile, columns, row.reference, row.permissions?.refreshing)
        : undefined;
      note.setAttribute("role", "status");
      note.innerHTML = finding;
      legend.before(note);
      note.insertAdjacentHTML("beforebegin", permissionFinding(row.permissions));
      if (row.hold) note.insertAdjacentHTML("beforebegin", holdFinding(row.hold));
      const reference = row.reference;
      const unread = row.verdict === "unknown";
      const button = (s: string, decision?: string) => {
        const control = queue.querySelector<HTMLButtonElement>(s);
        if (control && decision)
          control.dataset.gesture = JSON.stringify({ action: "review", decision, reference });
        return control;
      };
      const approval = { action: "review", decision: unread ? "confirm" : "approve", reference };
      const approve = button("[data-approve]");
      if (approve) approve.dataset.gesture = JSON.stringify(approval);
      const stop = button("[data-stop]", "stop");
      let busy = false,
        late = false;
      const fail = () => {
        if (selected !== row.id || !queue.isConnected) return;
        failed = reference;
        shown = "";
        paint();
      };
      async function decide(decision: string, reason?: string, exempt = false) {
        const choice = exempt ? { withoutAutoStop: true } : {};
        if (
          busy ||
          correcting?.busy() ||
          opening !== generation ||
          !live ||
          !queue.isConnected ||
          selected !== row.id ||
          frame.inert
        )
          return;
        if (
          decision === "approve" &&
          (late || approve?.disabled || !card.endSeen || Date.now() >= row.expiresAt)
        ) {
          // Only this press is refused. The next one follows what is on the card.
          if (late) paint();
          late = false;
          return;
        }
        busy = true;
        const controls = queue.querySelectorAll<HTMLButtonElement>(".dbar button");
        for (const b of controls) b.disabled = true;
        try {
          const flags =
            decision === "reject" || decision === "approve"
              ? { heavy: card.loadResult?.heavy === true, checked: !!latest.decision }
              : undefined;
          let token: unknown;
          if (decision === "approve" && unread) {
            token = await invoke("review", { decision: "confirm", reference, ...choice });
            if (typeof token !== "string" || !live || opening !== generation || !queue.isConnected)
              return;
            const modal = confirmRun(profile, row.mode ?? "read", row.sql, {
              action: "review",
              decision: "run",
              ...choice,
              reference,
              token,
            });
            confirmation = modal.dialog;
            if (
              !(await modal.answer) ||
              !live ||
              opening !== generation ||
              !queue.isConnected ||
              Date.now() >= row.expiresAt
            ) {
              await invoke("review", { decision: "dismiss", reference, token }).catch(() => {});
              if (live && opening === generation) {
                shown = "";
                paint();
              }
              return;
            }
            decision = "run";
          }
          const reply = await invoke("review", {
            decision,
            reference,
            token,
            reason,
            flags,
            ...choice,
          });
          if (!live || !queue.isConnected || decision === "stop") return;
          if (reply === "waiting") {
            if (opening === generation) {
              shown = "";
              paint();
            }
            return;
          }
          if (!inline) advance(nextWaiting(rows, row, selected), false);
        } catch {
          fail();
        } finally {
          refresh();
        }
      }
      if (stop) stop.onclick = () => void decide("stop");
      // Stop takes the place of Approve. If the read comes back, that is a change.
      if (!approve) {
        card.endSeen = same?.card.endSeen;
        display.items = items(row);
        return;
      }
      approve.disabled = true;
      const menu = approvalMenu(
        approve,
        minutes,
        approval,
        (exempt) => void decide("approve", undefined, exempt),
      );
      let latest = row;
      const bar = find(".dbar");
      const cue = bar.querySelector<HTMLElement>(".nb-msg");
      // Only a statement that can be approved has one.
      const indicator = queue.querySelector<HTMLElement>(".sql-frame");
      card.endSeen = !!indicator && !!same?.card.endSeen;
      if (cue && card.endSeen) cue.hidden = !display.note;
      let restoreFocus = !!same?.focused;
      const syncApproval = () => {
        const owned = setApproval(approve, latest, !indicator || !!hold || !card.endSeen || busy);
        if (indicator && cue) approvalCue(approve, sql, cue, owned, !!card.endSeen, evaluation);
        menu?.sync();
        display.note = !!cue && !cue.hidden;
        if (!restoreFocus || approve.disabled) return;
        if (document.activeElement === document.body) approve.focus({ preventScroll: true });
        restoreFocus = false;
      };
      const resume = () => {
        hold = undefined;
        if (!inline) advanced = "";
        syncApproval();
      };
      const wait = (next = newWait()) => {
        hold?.();
        restoreFocus ||= document.activeElement === approve;
        display.wait = next;
        hold = holdApproval(row, row.id, true, resume, next);
      };
      const adds = (next: Set<string>) => [...next].some((item) => !display.items.has(item));
      // A notification or advance needs a fresh guard even if a saved delay has expired.
      if (!same && !inline) {
        display.wait = newWait();
        hold = holdApproval(row, advanced, arrived, resume, display.wait);
      }
      if (!hold && (same ? same.held : inline || restored?.wait)) {
        const { ms, until } = same?.wait ?? restored?.wait ?? newWait();
        wait({ ms: until === undefined ? ms : Math.max(0, until - performance.now()) });
      }

      updateApproval = (next, drawn) => {
        latest = next;
        if (drawn) {
          if (adds(items(next))) wait();
          display.items = items(next);
        } else {
          // The card shows it once the press is over. That press must not approve without it.
          const found = assessment(card.sql, next.facts);
          late ||= adds(toRead(next, { ...card, ...found }, { protection, minutes }));
        }
        syncApproval();
      };
      if (inline && outer) {
        // A grid loading or a card settling above can move Approve under the pointer.
        place = (scrolled) => {
          const next = approve.getBoundingClientRect();
          const moved = approvalMoved(display.at ?? next, next, scrolled);
          display.at = next;
          if (!moved) return;
          wait();
          syncApproval();
        };
      }
      approve.onclick = (e) => {
        if (e.detail <= 1) void decide("approve");
      };
      button("[data-reject]", "reject")!.onclick = (e) => {
        if (e.detail <= 1) void decide("reject");
      };
      const revise = button("[data-deny-open]", row.verdict === "read" ? "takeOver" : undefined)!;
      const edit = (previous?: Correction) => {
        revise.outerHTML = denyField(card.id, previous?.value);
        const input = find<HTMLInputElement>("[data-deny-input]");
        const send = button("[data-deny]", "reject")!;
        send.onclick = (e) => {
          if (e.detail <= 1 && input.value.trim()) void decide("reject", input.value.trim());
        };
        input.onkeydown = (e) => {
          if (sendKey(e) && input.value.trim()) void decide("reject", input.value.trim());
          if (e.key === "Escape") {
            e.stopPropagation();
            find(".deny-field").replaceWith(revise);
            paint();
            button("[data-deny-open]")?.focus();
          }
        };
        if (!previous || focused) input.focus({ preventScroll: !!previous });
        if (previous)
          input.setSelectionRange(
            previous.selectionStart,
            previous.selectionEnd,
            previous.selectionDirection ?? undefined,
          );
      };
      openDraft = () => {
        if (revise.isConnected && !busy && !frame.inert) edit();
      };
      let requesting = false;
      revise.onclick = async () => {
        if (row.verdict !== "read") return edit();
        if (requesting) return;
        requesting = true;
        const confirmed = await changes.takeOver(reference, invoke).catch(() => undefined);
        requesting = false;
        if (!live || !queue.isConnected) return;
        if (confirmed === undefined) fail();
        if (confirmed) {
          // A retry that works must not keep the notice of the attempt that failed.
          if (failed === reference) {
            failed = undefined;
            shown = "";
          }
          changes.apply(rows);
          paint();
          if (rows.some((r) => r.reference === reference && r.id === selected && !r.startedAt))
            openDraft?.();
        }
        refresh();
      };
      if (draft) edit(draft);
      // The sticky actions grow with the draft. Measure the SQL only after restoring the visible space.
      restored?.restore();
      const releaseCue =
        indicator &&
        overflowCue(
          indicator,
          sql,
          () => {
            card.endSeen = true;
            syncApproval();
          },
          { pane, outer, bar, note: card.endSeen ? null : cue, request: card },
        );
      release = () => {
        // Ask and Queue can display the same request. Only its text and selection follow it.
        const input = find<HTMLInputElement>("[data-deny-input]");
        if (input) notes.save(row, rows, input);
        correcting?.release();
        menu?.close();
        confirmation?.close();
        releaseCue?.();
      };
    }
    function remember(row?: Review) {
      advanced = "";
      const keep = pendingRefresh(queue, pane, row);
      // Rebuild every approval control. Only the findings already seen and any remaining delay carry over.
      if (current && keep && keep !== "defer")
        retained.set(keep.reference, {
          restore: keep.restore,
          items: current.items,
          wait: hold ? current.wait : undefined,
        });
    }
    return { update, destroy, remember, place: (scrolled: number) => place?.(scrolled) };
  }
  async function readResult(item: HistItem, entry: Entry) {
    const kept = entry.kept
      ? ((await invoke("rows", {
          id: profile.profileId,
          activation,
          requestId: item.id,
        }).catch(() => null)) as Result | { note: string; databaseMessage?: string } | null)
      : null;
    if (item.status === "failed" && kept && "note" in kept) item.note = kept.note;
    const data = item.status === "approved" && kept && "rows" in kept ? kept : null;
    // Keep Tabulator out of the initial window until there are rows to display.
    const grid = data?.rows.length
      ? await import("./results").catch((error) => {
          console.error("Could not load the result grid", error);
          return null;
        })
      : null;
    const table = data && positional(data);
    if (table) item.result = { ...item.result, ...table, rows: grid ? table.rows : [] };
    else if (entry.truncated && entry.sentCount !== null)
      item.result = {
        ...item.result,
        fields: [],
        rows: [],
        rowCount: entry.rowCount ?? null,
        truncated: true,
      };
    const shareable = !!data || !!(kept && "note" in kept && kept.databaseMessage);
    return { data, table, grid, shareable };
  }
  async function showResult(item: HistItem, entry: Entry, completed: boolean, scroll: number) {
    const opening = generation;
    const { data, table, grid } = await readResult(item, entry);
    if (!live || opening !== generation || !detail.isConnected) return;
    detail.innerHTML = detailHtml(
      item,
      view === list ? "hist" : "audit",
      engine,
      !grid || !table?.rows.length,
      entry.sentCount,
      recordedFindings(item.sensitivity),
      entry.sharedAt ? false : entry.shared,
    );
    if (entry.shared === false || entry.sharedAt)
      detail
        .querySelector(".dt-result .dt-fact,.dt-msg")
        ?.insertAdjacentHTML("afterend", sharing(!!entry.sharedAt, entry.harness!));
    if (entry.sharedAt) {
      const time = document.createElement("time");
      time.textContent = decisionTime(entry.sharedAt);
      detail.querySelector(".sharing")?.append(time);
    }
    if (completed && item.status === "approved" && entry.approval?.source === "human")
      signal(detail.querySelector(".dt-status.ok .dt-st"), "cap");
    const title = document.createElement("h2");
    title.className = "request-title";
    const intent = find(".rq-intent");
    title.append(...intent.childNodes, close);
    intent.remove();
    pane.before(back, title);
    const toggle = find("[data-request-toggle]");
    toggle.onclick = () => {
      const block = find("#detail-rq");
      block.hidden = !block.hidden;
      toggle.setAttribute("aria-expanded", String(!block.hidden));
      find(".rq-label").textContent = block.hidden ? "Show request" : "Hide request";
    };
    if (grid && data && table?.rows.length)
      release = grid.showGrid(pane, item, data, table, showPending);
    pane.scrollTop = scroll;
  }
  pane.onclick = async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>("[data-copy-sql]");
    if (!button) return;
    try {
      await invoke("copy", { data: JSON.parse(button.dataset.copySql!) });
      button.innerHTML = checkIcon;
      traceCheck(button);
    } catch {
      button.innerHTML = xCircleIcon;
    }
  };
  if (first === "Ask") tab(askTab, false);
  return {
    ask: () => chat?.notice(),
    hasDraft: () => rows.some(notes.has),
    // Shows Queue, then the request a notification is about once its connection holds it.
    queue(id = "") {
      if (list.hidden) showPending();
      wanted = id;
      refresh();
    },
    preferences() {
      paint();
      refresh();
    },
    async update(snapshot: Snapshot & Roster, currentNumbers: Map<string, number>) {
      const mode = snapshot.modes?.find((m) => m.profileId === profile.profileId);
      const next = schemaRoute(profile, snapshot);
      const ready = snapshot.ready.includes(profile.profileId);
      // An agent's first successful connection leaves an existing direct catalog valid.
      if ((connected && !ready) || (disconnected && ready) || route !== next) {
        disconnected = !ready && (connected || disconnected);
        route = next;
        viewer?.destroy();
        viewer = undefined;
      }
      connected = ready;
      if (view === schema && !viewer && document.hasFocus()) void showSchema();
      registered = hasAgent(snapshot);
      numbers = currentNumbers;
      const recent = await trail.refresh(numbers);
      if (!live || !panel.isConnected) return;
      const current = rows.find((r) => r.id === selected);
      forgetClosed(new Set(snapshot.reviews.map((row) => row.reference)));
      protection = connectionProtection(profile, mode) ?? false;
      const before = received ? rows : undefined;
      received = true;
      // The host captured the label when it claimed this request. A later rename
      // must not change who appears to be asking while the person reads the SQL.
      // The history is read after the snapshot. A request it holds is decided for good.
      rows = localReviews(snapshot.reviews, profile, numbers, trail.find);
      if (rows.length && !ticker) ticker = setInterval(tick, 1000);
      if (!rows.length && ticker) {
        clearInterval(ticker);
        ticker = undefined;
      }
      for (const ref of retained.keys())
        if (!rows.some((r) => r.reference === ref && pending(r))) retained.delete(ref);
      notes.prune([...rows, ...snapshot.reviews.filter((r) => r.profileId !== profile.profileId)]);
      changes.apply(rows);
      checks.update(rows);
      history = recent.map((entry) => auditItem(entry, profile));
      if (!ask.hidden) void chat?.refresh();
      // A snapshot from before the click may not hold it yet.
      const asked = rows.find((r) => r.id === wanted);
      if (view === list && asked && !asked.waiting) {
        wanted = "";
        const writing = queue.querySelector("[data-deny-input]");
        if (!writing && !asked.startedAt && asked.id !== selected) return bring(asked.id);
      }
      if (advance(afterDecision(rows, current, trail.find(selected)?.state), true)) return;
      paint();
      if (
        before &&
        view === list &&
        !trail.unavailable() &&
        snapshot.ready.includes(profile.profileId)
      )
        signalQueue(list, before, rows, current, trail.empty() ? undefined : trail.find);
    },
    escape() {
      if (prompt) {
        dismiss();
        return true;
      }
      if (view === schema) return viewer?.escape() ?? false;
      if (view === ask) return chat?.escape() ?? false;
      if (!selected) return false;
      exit();
      return true;
    },
    destroy() {
      dismiss();
      if (!ask.hidden) chat?.hide();
      live = false;
      unbind();
      viewer?.destroy();
      clearInterval(ticker);
      checks.update([]);
      clear();
    },
  };
}
export type { Snapshot };
