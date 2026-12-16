import { capitalize, clock, escapeHtml } from "../../plugin/src/html";
import { agentBadge, checkIcon, xCircleIcon } from "../../plugin/src/icons";
import { overflowCue } from "../../plugin/src/overflow-cue";
import { detailHtml } from "../../plugin/src/render/detail";
import { mountResultGrid } from "../../plugin/src/render/grid";
import {
  auditItem,
  emptyListHtml,
  groupHeadHtml,
  paneEmptyHtml,
  queueRowHtml,
  recentRowHtml,
} from "../../plugin/src/render/inbox";
import { cardHtml, denyField } from "../../plugin/src/render/queue";
import { textSchema } from "../../plugin/src/sql/output";
import { classifyPg } from "../../plugin/src/sql/pg/classify";
import type { ActivityEntry, Card, HistItem } from "../../plugin/src/types";
import type { Profile } from "./profile";

const engine = "postgresql";
export type Review = Pick<
  Card,
  "id" | "session" | "sessionId" | "sql" | "createdAt" | "expiresAt" | "intent"
> & {
  reference: string;
  profileId: string;
  destinationRevision: string;
  startedAt?: number;
  stop?: "pending" | "sent" | "error";
};
type Snapshot = { reviews: Review[]; ready: string[] };
type Result = {
  fields: { name: string; typeOid: number }[];
  rows: (string | null)[][];
  truncated: boolean;
  rowCount: number | null;
};
export function positional(data: Result) {
  return {
    fields: data.fields.map((_, i) => ({ name: `c${i}` })),
    rows: data.rows.map((cells) => Object.fromEntries(cells.map((cell, i) => [`c${i}`, cell]))),
    truncated: data.truncated,
    rowCount: data.rowCount,
  };
}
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
  let failed: string | undefined;
  let live = true;
  const invoke = (action: string, args: object) =>
    window.__TAURI__.core.invoke("shell", { action, ...args });
  function clear() {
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
      list.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`) ?? find(".pane-tab")
    ).focus();
  }
  back.onclick = close.onclick = exit;
  function paint() {
    const pending = rows.filter((r) => !r.startedAt).length;
    find("#queueCount").textContent = pending ? String(pending) : "";
    const key = JSON.stringify([
      rows.map((r) => [r.reference, r.startedAt]),
      history.map((h) => h.id),
      selected,
    ]);
    if (previous !== key) {
      previous = key;
      const focus = list.contains(document.activeElement)
        ? (document.activeElement as HTMLElement)?.dataset.row
        : null;
      const open = rows
        .map((r) =>
          queueRowHtml(proposal(r), classifyPg(r.sql)?.class ?? "unknown", selected === r.id),
        )
        .join("");
      const recent = history.map((item) => recentRowHtml(item, selected === item.id)).join("");
      list.innerHTML =
        open || recent
          ? groupHeadHtml("Pending approval", pending, pending > 0) +
            (open || emptyListHtml("pending", profile.name)) +
            (recent ? groupHeadHtml("Recently resolved", 0) + recent : "")
          : emptyListHtml("queue", profile.name);
      if (focus)
        list
          .querySelector<HTMLElement>(`[data-row="${CSS.escape(focus)}"]`)
          ?.focus({ preventScroll: true });
    }
    const row = rows.find((r) => r.id === selected);
    const item = history.find((h) => h.id === selected);
    const next = row ? JSON.stringify([row.reference, row.startedAt, row.stop]) : (item?.id ?? "");
    empty.hidden = !!next;
    if (!next) {
      const agents = panel.querySelectorAll(".agent-chip").length;
      const waiting =
        pending || agents
          ? paneEmptyHtml(pending, "queue", {
              connection: profile.name,
              agents,
              active: !!panel.querySelector(".agent-chip.active"),
              auditEmpty: !history.length,
            })
          : initial;
      if (empty.innerHTML !== waiting) empty.innerHTML = waiting;
    }
    if (next !== shown) {
      shown = next;
      clear();
      close.hidden = !next;
      frame.dataset.show = next ? "detail" : "list";
      detail.hidden = !item;
      queue.hidden = !row;
      if (row) showCard(row);
      else if (item) void showResult(item);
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
  list.onclick = (event) => {
    if (!(event.target instanceof Element)) return;
    const id = event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
    if (!id) return;
    selected = id;
    paint();
    if (back.offsetWidth) back.focus();
    else list.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus();
  };
  function showCard(row: Review) {
    const card = proposal(row);
    if (failed === row.reference) card.executionNotice = "Connection or approval authority changed";
    card.schema = textSchema(card.sql, engine);
    const who = card.session;
    queue.innerHTML = `<div class="pd-who">${agentBadge(who?.harness ?? null)}<span class="pd-name">${escapeHtml(who?.project ?? card.sessionId)}</span><span class="pd-task">${escapeHtml(capitalize(who?.sessionLabel ?? ""))}</span></div>${cardHtml(card, engine, new Map())}`;
    const button = (s: string) => queue.querySelector<HTMLButtonElement>(s);
    const approve = button("[data-approve]");
    const stop = button("[data-stop]");
    let busy = false;
    async function decide(decision: string, reason?: string) {
      if (busy || !live || !queue.isConnected || selected !== row.id || frame.inert) return;
      if (
        decision === "approve" &&
        (!card.endSeen || !readable(card.sql) || Date.now() >= row.expiresAt)
      )
        return;
      busy = true;
      const controls = queue.querySelectorAll<HTMLButtonElement>(".dbar button");
      for (const b of controls) b.disabled = true;
      try {
        await invoke("review", { decision, reference: row.reference, reason });
        if (!live || !queue.isConnected || decision === "stop") return;
        const next = nextWaiting(rows, row, selected);
        if (next && frame.dataset.show === "detail" && !frame.inert) {
          const focus = document.activeElement;
          const follow =
            focus === document.body ||
            pane.contains(focus) ||
            (focus as HTMLElement | null)?.dataset.row === row.id;
          selected = next.id;
          paint();
          if (follow) {
            if (back.offsetWidth) back.focus();
            else list.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.id)}"]`)?.focus();
          }
        }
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
      approve.onclick = () => void decide("approve");
    }
    button("[data-reject]")!.onclick = () => void decide("reject");
    const revise = button("[data-deny-open]")!;
    revise.onclick = () => {
      revise.outerHTML = denyField(card.id, "");
      const input = find<HTMLInputElement>("[data-deny-input]");
      const send = button("[data-deny]")!;
      send.onclick = () => {
        if (input.value.trim()) void decide("reject", input.value.trim());
      };
      input.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing) send.click();
        if (e.key === "Escape") {
          e.stopPropagation();
          find(".deny-field").replaceWith(revise);
          revise.focus();
        }
      };
      input.focus();
    };
  }
  async function showResult(item: HistItem) {
    const data =
      item.status === "approved"
        ? ((await invoke("rows", { id: profile.profileId, requestId: item.id }).catch(
            () => null,
          )) as Result | null)
        : null;
    if (!live || shown !== item.id || !detail.isConnected) return;
    if (data) item.result = positional(data);
    detail.innerHTML = detailHtml(item, "hist", engine, false, false, {
      unknown: "Check the database before trying again.",
      missing: "These rows are not available.",
    });
    const toggle = find("[data-request-toggle]");
    toggle.onclick = () => {
      const block = find("#detail-rq");
      block.hidden = !block.hidden;
      toggle.setAttribute("aria-expanded", String(!block.hidden));
      find(".rq-label").textContent = block.hidden ? "Show request" : "Hide request";
    };
    if (!data || !item.result?.rows.length) return;
    find(".res-tools").remove();
    const grid = mountResultGrid(
      find("[data-result-grid]"),
      item.result,
      Math.max(150, pane.clientHeight - 225),
      { pager: find("[data-grid-pager]"), count: find("[data-grid-count]") },
      data.fields.map((f) => f.name),
    );
    release = () => grid.destroy();
  }
  pane.onclick = async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>("[data-copy-sql]");
    if (!button) return;
    try {
      await navigator.clipboard.writeText(JSON.parse(button.dataset.copySql!));
      button.innerHTML = checkIcon;
    } catch {
      button.innerHTML = xCircleIcon;
    }
  };
  return {
    async update(snapshot: Snapshot) {
      const result = (await invoke("history", { id: profile.profileId })) as {
        page: ActivityEntry[];
      };
      if (!live || !panel.isConnected) return;
      rows = localReviews(snapshot.reviews, profile);
      history = result.page.map((entry) => auditItem(entry, profile.name));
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
