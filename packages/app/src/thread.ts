import { EXECUTION_UNKNOWN, escapeHtml, formatCount } from "../../ui/src/html";
import { arrowUpRight, chevronDown, chevronRight, pencilIcon } from "../../ui/src/icons";
import { outcome, resultGrid } from "../../ui/src/render/detail";
import { auditItem, rowFact } from "../../ui/src/render/inbox";
import { requestTitle, sqlBlockHtml } from "../../ui/src/render/queue";
import type { HistItem } from "../../ui/src/types";
import { askAgents } from "./agents";
import { refreshIcon, setText } from "./appearance";
import type { Entry } from "./history";
import type { Profile } from "./profile";
import { askMark, sharing, sharingLabel } from "./queue";
import type { positional, Result } from "./result-row";
import type { Review } from "./review";

export const dayTime = (at: number) =>
  new Date(at).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
export const unavailable = "This message is unavailable.";
const endings = (agent: string) => ({
  stopped: "Reply stopped.",
  signedOut: `Sign in to ${agent}.`,
  unsupported: `${agent} couldn’t start. Try updating it.`,
  notClosed: `${agent} couldn’t run safely.`,
  limit: `${agent} reached its usage limit.`,
  failed: "Reply failed.",
  tooLong: "The reply was too long. Ask a simpler question.",
});
type Retry = "question" | "draft";
export const busy = (agent: string) => `${agent} is busy.`;
export const suggestion = (text: string) =>
  `<button type="button" class="plain suggest" data-gesture="ask-suggest">${arrowUpRight}<span dir="auto">${escapeHtml(text)}</span></button>`;

export function statusLine(parent: Element, message: string, retry?: Retry, next?: string) {
  let line = parent.querySelector(".continue");
  if (!message && !retry && !next) return line?.remove();
  if (!line) {
    line = document.createElement("div");
    line.className = "continue";
    line.innerHTML = '<span role="status"></span>';
    parent.insertBefore(line, parent.querySelector(":scope > .compose"));
  }
  setText(line.firstElementChild, message);
  const offered = line.querySelector(".suggest");
  if (message || offered?.textContent !== next) {
    offered?.remove();
    if (!message && next) line.firstElementChild!.insertAdjacentHTML("afterend", suggestion(next));
  }
  let button = line.querySelector<HTMLButtonElement>("[data-ask-retry]");
  if (!retry) return button?.remove();
  if (!button) {
    line.insertAdjacentHTML(
      "beforeend",
      `<button class="plain retry" data-ask-retry title="Try again">${refreshIcon}Try again</button>`,
    );
    button = line.querySelector<HTMLButtonElement>("[data-ask-retry]")!;
  }
  button.dataset.gesture = retry === "draft" ? "ask-resend" : "ask-retry";
}
export type Message = {
  id: number;
  author: "person" | "agent";
  parts: ({ text: string } | { request: string })[] | null;
  end: keyof ReturnType<typeof endings> | "done" | null;
  tool?: string | null;
  next?: string;
};
type CardView = { update(row: Review): void; place(scrolled: number): void; destroy(): void };
/** Shows or folds `content` under `button`, and keeps the person's place around it. */
export type Fold = (button: HTMLElement, content: HTMLElement, toggle: () => void) => void;
export type CardFactory = (
  queue: HTMLElement,
  pane: HTMLElement,
  statement: (sql: HTMLElement) => void,
) => CardView;
export type ReadResult = (
  item: HistItem,
  entry: Entry,
) => Promise<{
  data: Result | null;
  table: ReturnType<typeof positional> | null;
  grid: typeof import("./results") | null;
  shareable: boolean;
}>;

function fold(bar: HTMLElement, content: HTMLElement, around: Fold, name: string, label: string) {
  const button = document.createElement("button");
  button.className = `plain block-toggle ${name}-toggle`;
  button.setAttribute("aria-controls", content.id);
  button.setAttribute("aria-expanded", String(!content.hidden));
  button.innerHTML = `${chevronDown}${escapeHtml(label)}`;
  bar.prepend(button);
  button.onclick = () =>
    around(button, content, () => {
      content.hidden = !content.hidden;
      button.setAttribute("aria-expanded", String(!content.hidden));
    });
  return button;
}

function section(
  content: HTMLElement,
  around: Fold,
  name: "message" | "sql",
  prepare?: () => void,
) {
  const bar = document.createElement("div");
  bar.className = "block-bar";
  content.before(bar);
  const button = fold(bar, content, around, name, name === "sql" ? "SQL" : "Message");
  const tools = () => {
    prepare?.();
    const copy = content.querySelector(".copy-sql");
    if (copy) bar.append(copy);
  };
  if (prepare) button.addEventListener("click", tools, { once: true, capture: true });
  else if (name === "sql") tools();
}

function receipt(
  host: HTMLElement,
  entry: Entry,
  item: HistItem,
  profile: Profile,
  shareable: boolean,
  around: Fold,
) {
  const { cls, icon, label, attr, message, line } = outcome(item);
  const done = item.status === "approved";
  const failed = item.status === "failed";
  const rows = item.result?.rows.length;
  const amount = done ? rowFact(item) : label;
  const fact =
    rows && item.result?.affectedRows == null
      ? ""
      : `<strong class="${done ? "row-total" : item.note === EXECUTION_UNKNOWN ? "err" : ""}">${amount}</strong>`;
  const offer = entry.shared === false && shareable && !entry.previousDestination;
  const status = offer
    ? `<button type="button" class="plain sharing" aria-haspopup="dialog">${sharingLabel(false, entry.harness!)}${chevronDown}</button>`
    : sharing(entry.shared !== false, entry.harness!);
  const id = `proof-${escapeHtml(item.id)}`;
  host.className = `query-receipt ${cls}`;
  host.innerHTML = `<div class="line"><div class="result-title">${icon}<bdi>${requestTitle(item, "postgresql")}</bdi>${fact}</div>
    <time>${dayTime(item.resolvedAt)}</time>${done || (failed && item.note !== EXECUTION_UNKNOWN) ? status : ""}</div>
    <div class="proof" id="${id}" hidden><div class="query-source">${escapeHtml(item.id)}
    ${entry.previousDestination ? "" : `<span>${escapeHtml(profile.database)}</span>`}<span>${escapeHtml(attr || label)}</span></div></div>`;
  const proof = host.querySelector<HTMLElement>(".proof")!;
  section(proof, around, "sql", () =>
    proof.insertAdjacentHTML("afterbegin", sqlBlockHtml(item.sql, false, "postgresql")),
  );
  const head = host.querySelector(".line")!;
  if (line) head.insertAdjacentHTML("beforeend", `<p>${escapeHtml(line)}</p>`);
  if (
    message &&
    (failed || item.reason || (item.declinedBy !== "human" && item.status === "rejected"))
  ) {
    const body = document.createElement("div");
    body.className = `dt-msg ${message.tone ?? ""}`;
    body.id = `message-${item.id}`;
    body.textContent = message.text;
    head.after(body);
    section(body, around, "message");
  }
  if (!done && !failed) head.insertAdjacentHTML("beforeend", "<p>No query ran.</p>");
  if (item.result?.truncated || entry.truncated)
    head.insertAdjacentHTML(
      "afterend",
      `<p class="notice">The result was truncated.${item.result?.rowCount == null ? " The total is unknown." : ""}</p>`,
    );
  if (done && !rows && (entry.sentCount || entry.rowCount))
    head.insertAdjacentHTML("afterend", '<p class="notice">These rows are not available.</p>');
}

type Slot = { host: HTMLElement; card?: CardView; release?: () => void; decided?: Entry };

export function repeatable(entry?: Pick<Entry, "verdict" | "state" | "error">) {
  return (
    entry?.verdict === "read" &&
    (entry.state === "approved" || (entry.state === "failed" && entry.error !== EXECUTION_UNKNOWN))
  );
}

export function outside(pane: Pick<DOMRect, "top" | "bottom">, requests: HTMLElement[]) {
  for (const section of requests) {
    const rect = section.getBoundingClientRect();
    if (rect.bottom <= pane.top || rect.top >= pane.bottom)
      return { section, below: rect.top >= pane.bottom, count: requests.length };
  }
}

// Messages only grow at the end. Keep the nodes above it, including SQL selections and live grids.
export function thread(
  root: HTMLElement,
  profile: Profile,
  agent: string,
  card: CardFactory,
  read: ReadResult,
  showQueue: () => void,
  around: Fold,
  // The content changed. The owner of the scroll keeps the person's place, then calls `place`.
  settle: (decided?: HTMLElement) => void,
) {
  const name = askAgents[agent];
  const slots = new Map<string, Slot>();
  const previews = new Map<HTMLElement, () => void>();
  const messages = new Map<number, HTMLElement>();
  let turn: HTMLElement | undefined;
  let last: Message | undefined;
  let retry = false;
  let next: string | undefined;
  let refusal: Retry | "suggestion" | undefined;
  let before: Element | null = null;
  let pending: HTMLElement[] = [];
  function ending() {
    if (!last?.parts || !last.end || last.end === "done") return "";
    if (
      last.end === "stopped" &&
      !last.parts.length &&
      turn?.querySelector(".user") &&
      !turn.querySelector("[data-request]")
    )
      return "Stopped. No query ran.";
    return endings(name)[last.end];
  }
  function status() {
    statusLine(
      turn ?? root,
      refusal ? busy(name) : ending(),
      refusal === "suggestion"
        ? undefined
        : refusal === "draft"
          ? "draft"
          : retry
            ? "question"
            : undefined,
      next,
    );
  }
  function append(m: Message) {
    const person = m.author === "person";
    if (!turn || person) {
      turn?.querySelector(".edit")?.remove();
      turn?.querySelector("[data-retry-source]")?.removeAttribute("data-retry-source");
      turn = document.createElement("article");
      turn.className = "turn";
      root.insertBefore(turn, before);
      retry = false;
    }
    const block = document.createElement("div");
    block.className = person ? "user" : "answer";
    block.innerHTML = person
      ? '<span class="sr-only">You</span>'
      : `<span class="speaker"><span class="sr-only">${name}</span>${askMark(agent)}</span>`;
    turn.insertBefore(block, turn.querySelector(".continue"));
    messages.set(m.id, block);
    return block;
  }
  function update(batch: Message[], writable: boolean) {
    let grew: { paragraph: Element; offset: number } | undefined;
    const previous = last;
    for (const m of batch) {
      if (messages.has(m.id) && (m.id !== last?.id || last.end)) continue;
      if (turn && m.author === "person") statusLine(turn, ending());
      last = m;
      const block = messages.get(m.id) ?? append(m);
      if (!m.parts) {
        block.textContent = unavailable;
        continue;
      }
      for (const [i, part] of m.parts.entries()) {
        const node = block.children[i + 1];
        if ("text" in part) {
          const p = node ?? document.createElement("p");
          p.setAttribute("dir", "auto");
          // A reading mark may split the paragraph. Only its last text node grows.
          const text = p.lastChild;
          const old = p.textContent ?? "";
          if (old !== part.text) {
            const append = text instanceof Text && part.text.startsWith(old);
            const added = append ? part.text.slice(old.length) : part.text;
            if (append) text.appendData(added);
            else p.textContent = part.text;
            if (!grew && m.author === "agent") {
              const start = added.search(/\S/);
              if (start >= 0) grew = { paragraph: p, offset: append ? old.length + start : 0 };
            }
          }
          if (!node) block.append(p);
          if (!before && m.author === "person") p.setAttribute("data-retry-source", "");
        } else if (!node) {
          const host = document.createElement("div");
          host.dataset.request = part.request;
          block.append(host);
          slots.set(part.request, { host });
        }
      }
    }
    if (before) {
      if (turn) statusLine(turn, ending());
      return;
    }
    const source = turn?.querySelector("[data-retry-source]");
    const edit = turn?.querySelector(".edit");
    if (!writable || !last?.end || !source) edit?.remove();
    else if (!edit)
      source.insertAdjacentHTML(
        "beforebegin",
        `<button class="plain edit" data-edit aria-label="Edit message" title="Edit message">${pencilIcon}</button>`,
      );
    const decisions = [...(turn?.querySelectorAll<HTMLElement>("[data-request]") ?? [])].map(
      (el) => slots.get(el.dataset.request!)?.decided,
    );
    const safe = !!(writable && last?.end && source && decisions.every(repeatable));
    const offer =
      writable && last?.end === "done" && profile.settings.schemaAccess && decisions.every(Boolean)
        ? last.next
        : undefined;
    if (previous !== last || retry !== safe || next !== offer) {
      if (previous && previous.id !== last?.id) refusal = undefined;
      retry = safe;
      next = offer;
      status();
    }
    return grew;
  }
  // WebKit can lay out a card half drawn. The conversation is then too short for its scroll, which
  // drops, up to the top, and nothing brings it back.
  function freeze() {
    const { minHeight } = root.style;
    root.style.minHeight = `${root.offsetHeight}px`;
    return () => {
      root.style.minHeight = minHeight;
    };
  }
  function connecting(slot: Slot) {
    if (!slot.card && slot.host.hasChildNodes()) return;
    const release = freeze();
    slot.card?.destroy();
    slot.card = undefined;
    slot.host.inert = false;
    slot.host.innerHTML = '<p class="notice">Connecting…</p>';
    release();
  }
  async function resolve(entry: Entry) {
    const slot = slots.get(entry.id);
    if (!slot || slot.decided) return;
    if (entry.decidedAt == null) {
      if (slot.host.inert && entry.state !== "executing") connecting(slot);
      return;
    }
    slot.decided = entry;
    const { host } = slot;
    const item = auditItem(entry, entry.previousDestination ? null : profile);
    const { data, table, grid, shareable } = await read(item, entry);
    if (!host.isConnected) return;
    const live = slot.card && host;
    const release = freeze();
    const drawn = () => {
      release();
      settle(live);
    };
    slot.card?.destroy();
    slot.card = undefined;
    host.inert = false;
    receipt(host, entry, item, profile, shareable, around);
    if (!data || !grid || !table?.rows.length) return drawn();
    const pane = document.createElement("div");
    const n = data.rows.length;
    pane.className = "grid-slot";
    pane.dataset.preview = String(Math.min(n, 3));
    pane.innerHTML = resultGrid();
    host.querySelector(".line")!.after(pane);
    const bar = pane.querySelector<HTMLElement>(".res-bar")!;
    const body = pane.querySelector<HTMLElement>("[data-result-grid]")!;
    body.id = `rows-${entry.id}`;
    const count = data.rowCount ?? n;
    fold(bar, body, around, "row", `${formatCount(count)} ${count === 1 ? "row" : "rows"}`);
    if (n > 3) {
      pane.classList.add("partial");
      bar.insertAdjacentHTML(
        "beforeend",
        `<button class="plain cut"><span>Showing <b>3</b> rows</span>${chevronRight}</button>`,
      );
      pane.querySelector<HTMLButtonElement>(".cut")!.onclick = () =>
        pane.querySelector<HTMLButtonElement>("[data-result-zoom]")!.click();
    }
    // Reserve the preview height above, but only mount a full grid near the viewport.
    previews.set(pane, () => {
      slot.release = grid.showGrid(pane, item, data, table, showQueue);
    });
    drawn();
  }
  function paint(rows: Review[]) {
    const release = freeze();
    pending = [];
    for (const [id, slot] of slots) {
      if (slot.decided) continue;
      const row = rows.find((r) => r.id === id);
      if (!row || row.waiting) {
        if (!row && slot.card) slot.host.inert = true;
        else connecting(slot);
        continue;
      }
      slot.host.inert = false;
      if (!slot.card) {
        slot.host.innerHTML =
          '<p class="notice" hidden>Auto mode held this query for review.</p><section class="review-slot" tabindex="0" aria-label="Query"><div class="queue"></div></section>';
        slot.card = card(
          slot.host.querySelector(".queue")!,
          slot.host.querySelector("section")!,
          (sql) => {
            sql.id = `statement-${id}`;
            section(sql, around, "sql");
          },
        );
      }
      slot.host.querySelector("p")!.hidden = !row.hold || !!row.startedAt;
      if (!row.startedAt) pending.push(slot.host.querySelector("section")!);
      slot.card.update(row);
    }
    release();
  }
  return {
    update,
    refused(source?: typeof refusal) {
      if (refusal === source) return;
      refusal = source;
      status();
    },
    paint,
    resolve,
    // `scrolled` is how far the person scrolled since the last time.
    place(scrolled = 0) {
      for (const [pane, mount] of previews) {
        const rect = pane.getBoundingClientRect();
        if (!rect.height || rect.bottom < -innerHeight || rect.top > innerHeight * 2) continue;
        previews.delete(pane);
        mount();
      }
      if (pending.length) for (const slot of slots.values()) slot.card?.place(scrolled);
    },
    prepend(batch: Message[]) {
      const current = turn,
        latest = last,
        canRetry = retry;
      before = root.firstElementChild;
      turn = undefined;
      update(batch, false);
      before = null;
      turn = current;
      last = latest;
      retry = canRetry;
    },
    get last() {
      return last;
    },
    get retry() {
      return retry;
    },
    get unresolved() {
      return [...slots]
        .filter(([, s]) => !s.decided && (!s.card || s.host.inert))
        .map(([id]) => id);
    },
    get pending() {
      return pending;
    },
    request: (id: string) => slots.get(id)?.host,
    destroy() {
      previews.clear();
      for (const slot of slots.values()) {
        slot.card?.destroy();
        slot.release?.();
      }
      root.replaceChildren();
    },
  };
}
