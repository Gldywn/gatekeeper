import { capitalize, clock, escapeHtml } from "../../plugin/src/html";
import { agentBadge, checkIcon, xCircleIcon } from "../../plugin/src/icons";
import { overflowCue } from "../../plugin/src/overflow-cue";
import { detailHtml } from "../../plugin/src/render/detail";
import {
  auditItem,
  emptyListHtml,
  groupHeadHtml,
  paneEmptyHtml,
  queueRowHtml,
  recentRowHtml,
} from "../../plugin/src/render/inbox";
import { cardHtml, denyField } from "../../plugin/src/render/queue";
import { classifyPg } from "../../plugin/src/sql/pg/classify";
import { recordedSensitivity } from "../../plugin/src/sql/schema";
import type { Card, HistItem } from "../../plugin/src/types";
import { assessment, type TableFacts } from "./assessment";
import { type Entry, historyList } from "./history";
import { concernText, type Finding } from "./models";
import type { Profile } from "./profile";
import { positional, type Result, showGrid } from "./results";

const engine = "postgresql";
export type Review = Pick<
  Card,
  "id" | "session" | "sessionId" | "sql" | "createdAt" | "expiresAt" | "intent"
> & {
  reference: string;
  profileId: string;
  destinationRevision: string;
  startedAt?: number;
  waiting?: boolean;
  facts?: TableFacts[] | null;
  decision?: Finding | null;
  stop?: "pending" | "sent" | "error";
};
type Snapshot = { reviews: Review[]; ready: string[]; automatic?: string[] };
export function localReviews(
  reviews: Review[],
  profile: Pick<Profile, "profileId" | "destinationRevision">,
) {
  return reviews
    .filter(
      (r) =>
        r.profileId === profile.profileId && r.destinationRevision === profile.destinationRevision,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
}
export function readable(sql: string) {
  try {
    const verdict = classifyPg(sql);
    return !!verdict && !verdict.blocked && verdict.class === "read";
  } catch {
    return false;
  }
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
function proposal(row: Review): Card {
  const { startedAt, stop } = row;
  return {
    ...row,
    leaseId: row.reference,
    leaseExpiresAt: row.expiresAt,
    state: startedAt ? "executing" : "ready",
    run: startedAt
      ? {
          attemptId: row.reference,
          startedAt,
          ended: false,
          limitMs: 0,
          stop: stop
            ? {
                by: "operator",
                atMs: 0,
                state: stop === "error" ? "idle" : stop,
                inFlight: stop === "pending",
                attempts: 1,
                error: stop === "error" ? "Try again" : undefined,
              }
            : undefined,
        }
      : undefined,
  };
}
export function inbox(panel: HTMLElement, profile: Profile, refresh: () => void) {
  const find = <T extends HTMLElement = HTMLElement>(s: string) => panel.querySelector<T>(s)!;
  const list = find("#listQueue");
  const audit = find("#listAudit");
  const queueTab = find<HTMLButtonElement>('[aria-controls="listQueue"]');
  const auditTab = find<HTMLButtonElement>('[aria-controls="listAudit"]');
  const frame = find("#inbox");
  const pane = find("#detailBody");
  const queue = find("#queue");
  const detail = find("#detail");
  const empty = find(".pane-empty-host");
  const initial = empty.innerHTML;
  const back = find("button.pane-back");
  const close = find("button.pane-close");
  let selected = "",
    shown = "",
    previous = "";
  let rows: Review[] = [],
    history: HistItem[] = [];
  let release: (() => void) | undefined;
  const trail = historyList(audit, profile, () => selected);
  let generation = 0;
  let failed: string | undefined;
  let live = true;
  const invoke = (action: string, args: object) =>
    window.__TAURI__.core.invoke("shell", { action, ...args });
  function clear() {
    generation++;
    release?.();
    release = undefined;
    queue.replaceChildren();
    detail.replaceChildren();
    pane.scrollTop = 0;
  }
  function exit() {
    const id = selected;
    selected = "";
    paint();
    (
      (audit.hidden ? list : audit).querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`) ??
      find('.pane-tab[aria-selected="true"]')
    ).focus();
  }
  back.onclick = close.onclick = exit;
  function tab(history: boolean) {
    audit.hidden = !history;
    list.hidden = history;
    for (const [button, active] of [
      [queueTab, !history],
      [auditTab, history],
    ] as const) {
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
    }
    selected = "";
    previous = "";
    paint();
    (history ? auditTab : queueTab).focus();
  }
  queueTab.onclick = () => tab(false);
  auditTab.onclick = () => tab(true);
  find(".pane-tabs").onkeydown = (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      tab(audit.hidden);
    }
  };
  function paint() {
    const pending = rows.filter((r) => !r.startedAt).length;
    find("#queueCount").textContent = pending ? String(pending) : "";
    const badge = find("[data-results-queue]");
    if (badge) {
      badge.hidden = !pending;
      badge.querySelector(".n")!.textContent = String(pending);
    }
    const key = JSON.stringify([
      rows.map((r) => [r.reference, r.startedAt]),
      history.map((h) => h.id),
      trail.unavailable(),
      selected,
    ]);
    if (previous !== key) {
      previous = key;
      trail.paint();
      const focus = list.contains(document.activeElement)
        ? (document.activeElement as HTMLElement)?.dataset.row
        : null;
      const open = rows
        .map((r) =>
          queueRowHtml(
            proposal(r),
            r.waiting ? "read" : (classifyPg(r.sql)?.class ?? "unknown"),
            selected === r.id,
          ),
        )
        .join("");
      const recent = history.map((item) => recentRowHtml(item, selected === item.id)).join("");
      list.innerHTML =
        open || recent
          ? groupHeadHtml("Pending approval", pending, pending > 0) +
            (open || emptyListHtml("pending", profile.name)) +
            (recent ? groupHeadHtml("Recently resolved", 0) + recent : "")
          : emptyListHtml("queue", profile.name);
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
    const row = rows.find((r) => r.id === selected && !r.waiting);
    const entry = trail.find(selected);
    const item = entry && auditItem(entry, profile.name);
    const next = row
      ? JSON.stringify([
          row.reference,
          row.startedAt,
          row.stop,
          row.facts !== undefined,
          row.decision,
          profile.settings,
        ])
      : (item?.id ?? "");
    empty.hidden = !!next;
    if (!next) {
      const agents = panel.querySelectorAll(".agent-chip").length;
      const waiting =
        !audit.hidden || pending || agents
          ? paneEmptyHtml(pending, audit.hidden ? "queue" : "audit", {
              connection: profile.name,
              agents,
              active: !!panel.querySelector(".agent-chip.active"),
              auditEmpty: false,
            })
          : initial;
      if (empty.innerHTML !== waiting) empty.innerHTML = waiting;
      empty.classList.toggle(
        "awaiting",
        audit.hidden && !!rows.length && rows.every((r) => r.waiting),
      );
    }
    const draft =
      row &&
      !row.startedAt &&
      queue.querySelector<HTMLElement>("[data-card]")?.dataset.card === row.id
        ? queue.querySelector<HTMLInputElement>("[data-deny-input]")
        : null;
    if (next !== shown) {
      // Refresh late findings without taking focus or losing a change request.
      const focused = draft === document.activeElement;
      const top = pane.scrollTop;
      const sqlTop = queue.querySelector(".card .sql")?.scrollTop ?? 0;
      shown = next;
      clear();
      close.hidden = !next;
      frame.dataset.show = next ? "detail" : "list";
      detail.hidden = !item;
      queue.hidden = !row;
      if (row) showCard(row, draft, focused);
      else if (item && entry) void showResult(item, entry);
      if (draft) {
        find(".card .sql").scrollTop = sqlTop;
        pane.scrollTop = top;
      }
    }
    for (const r of rows) {
      const left = r.expiresAt - Date.now();
      const timer = list.querySelector<HTMLElement>(`[data-row="${CSS.escape(r.id)}"] .ix-side`);
      const value = clock(r.startedAt ? Date.now() - r.startedAt : left);
      if (timer) timer.textContent = value;
      if (row === r) {
        const time = queue.querySelector<HTMLElement>(".lease,.run-clock");
        if (time) time.textContent = value;
        if (left <= 0) queue.querySelector("[data-approve]")?.setAttribute("disabled", "");
      }
    }
  }
  list.onclick = audit.onclick = (event) => {
    if (!(event.target instanceof Element)) return;
    const id = event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
    if (!id || rows.some((r) => r.id === id && r.waiting)) return;
    selected = id;
    paint();
    if (back.offsetWidth) back.focus();
    else
      (audit.hidden ? list : audit)
        .querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)
        ?.focus();
  };
  function advance(next: Review | undefined) {
    if (!next || !audit.hidden || frame.dataset.show !== "detail" || frame.closest("[inert]"))
      return false;
    const focus = document.activeElement;
    const follow =
      focus === document.body ||
      pane.contains(focus) ||
      (focus as HTMLElement | null)?.dataset.row === selected;
    selected = next.id;
    paint();
    if (follow && !document.querySelector("dialog[open]")) {
      if (back.offsetWidth) back.focus();
      else list.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.id)}"]`)?.focus();
    }
    return true;
  }
  function showCard(row: Review, draft: HTMLInputElement | null, focused: boolean) {
    const opening = generation;
    const card = proposal(row);
    if (failed === row.reference) card.executionNotice = "Connection or approval authority changed";
    Object.assign(card, assessment(card.sql, row.facts, profile.settings));
    const who = card.session;
    queue.innerHTML = `<div class="pd-who">${agentBadge(who?.harness ?? null)}<span class="pd-name">${escapeHtml(who?.project ?? card.sessionId)}</span><span class="pd-task">${escapeHtml(capitalize(who?.sessionLabel ?? ""))}</span></div>${cardHtml(card, engine, new Map())}`;
    const note = queue.querySelector<HTMLElement>(".cs-auto");
    if (note) note.innerHTML = concernText(row.decision);
    const button = (s: string) => queue.querySelector<HTMLButtonElement>(s);
    const approve = button("[data-approve]");
    const stop = button("[data-stop]");
    let busy = false;
    async function decide(decision: string, reason?: string) {
      if (
        busy ||
        opening !== generation ||
        !live ||
        !queue.isConnected ||
        selected !== row.id ||
        frame.inert
      )
        return;
      if (
        decision === "approve" &&
        (!card.endSeen || !readable(card.sql) || Date.now() >= row.expiresAt)
      )
        return;
      busy = true;
      const controls = queue.querySelectorAll<HTMLButtonElement>(".dbar button");
      for (const b of controls) b.disabled = true;
      try {
        const flags =
          decision === "approve"
            ? {
                sensitivity: recordedSensitivity(card.schema),
                heavy: card.loadResult?.heavy === true,
              }
            : undefined;
        await invoke("review", { decision, reference: row.reference, reason, flags });
        if (!live || !queue.isConnected || decision === "stop") return;
        advance(nextWaiting(rows, row, selected));
      } catch {
        if (selected === row.id && queue.isConnected) {
          failed = row.reference;
          shown = "";
          paint();
        }
      } finally {
        refresh();
      }
    }
    if (stop) stop.onclick = () => void decide("stop");
    if (!approve) return;
    approve.disabled = true;
    const bar = find(".dbar");
    if (readable(card.sql)) {
      const note = bar.querySelector<HTMLElement>(".nb-msg");
      release = overflowCue(
        find(".sql-frame"),
        find(".card .sql"),
        () => {
          card.endSeen = true;
          approve.disabled = busy || Date.now() >= card.expiresAt;
          approve.removeAttribute("aria-describedby");
          if (note) note.style.visibility = "hidden";
        },
        { pane, bar, note, request: card },
      );
      approve.onclick = (e) => {
        if (e.detail <= 1) void decide("approve");
      };
    }
    button("[data-reject]")!.onclick = (e) => {
      if (e.detail <= 1) void decide("reject");
    };
    const revise = button("[data-deny-open]")!;
    const edit = (previous?: HTMLInputElement) => {
      revise.outerHTML = denyField(card.id, previous?.value);
      const input = find<HTMLInputElement>("[data-deny-input]");
      const send = button("[data-deny]")!;
      send.onclick = (e) => {
        if (e.detail <= 1 && input.value.trim()) void decide("reject", input.value.trim());
      };
      input.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing) send.click();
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
    revise.onclick = () => edit();
    if (draft) edit(draft);
  }
  async function showResult(item: HistItem, entry: Entry) {
    const opening = generation;
    const data =
      item.status === "approved" && entry.kept
        ? ((await invoke("rows", { id: profile.profileId, requestId: item.id }).catch(
            () => null,
          )) as Result | null)
        : null;
    if (!live || opening !== generation || !detail.isConnected) return;
    const table = data && positional(data);
    if (table) item.result = table;
    else if (entry.truncated && entry.sentCount !== null)
      item.result = { fields: [], rows: [], rowCount: entry.rowCount ?? null, truncated: true };
    detail.innerHTML = detailHtml(item, audit.hidden ? "hist" : "audit", engine, false, false, {
      unknown: "Check the database before trying again.",
      missing: "These rows are not available.",
      sentCount: entry.sentCount,
    });
    const toggle = find("[data-request-toggle]");
    toggle.onclick = () => {
      const block = find("#detail-rq");
      block.hidden = !block.hidden;
      toggle.setAttribute("aria-expanded", String(!block.hidden));
      find(".rq-label").textContent = block.hidden ? "Show request" : "Hide request";
    };
    if (!data || !table?.rows.length) return;
    release = showGrid(pane, item, data, table, () => tab(false));
  }
  pane.onclick = async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>("[data-copy-sql]");
    if (!button) return;
    try {
      await invoke("copy", { data: JSON.parse(button.dataset.copySql!) });
      button.innerHTML = checkIcon;
    } catch {
      button.innerHTML = xCircleIcon;
    }
  };
  return {
    preferences() {
      paint();
      refresh();
    },
    async update(snapshot: Snapshot) {
      const recent = await trail.refresh();
      if (!live || !panel.isConnected) return;
      const current = rows.find((r) => r.id === selected);
      rows = localReviews(snapshot.reviews, profile);
      history = recent.map((entry) => ({
        ...auditItem(entry, profile.name),
        sensitivity: entry.sensitivity,
      }));
      if (advance(afterDecision(rows, current, trail.find(selected)?.state))) return;
      paint();
    },
    escape() {
      if (!selected) return false;
      exit();
      return true;
    },
    destroy() {
      live = false;
      clear();
    },
  };
}
export type { Snapshot };
