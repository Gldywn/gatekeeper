import "./conversation.css";
import { escapeHtml as esc } from "../../ui/src/html";
import {
  checkIcon,
  chevronDown,
  chevronLeft,
  clockIcon,
  messageIcon,
  moreIcon,
  pencilIcon,
  sendIcon,
  terminalIcon,
} from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { emptyListHtml, groupHeadHtml, paneEmptyHtml } from "../../ui/src/render/inbox";
import { absence, needsPerson } from "./absence";
import { askAgents } from "./agents";
import { setText } from "./appearance";
import type { Entry } from "./history";
import { glyph } from "./models";
import { connectionAction } from "./modes";
import { catalogReader } from "./permissions";
import { confirmChange, type Profile } from "./profile";
import { askMark, sharing as resultLabel, vignette } from "./queue";
import { latest, sendKey } from "./readiness";
import { type Arrival, unreadLine, unreadStart } from "./reply";
import type { Review } from "./review";
import { saveSettings } from "./settings";
import { showDialog } from "./sheet";
import {
  busy,
  type CardFactory,
  type Fold,
  type Message,
  outside,
  type ReadResult,
  suggestion,
  thread,
  unavailable,
} from "./thread";

const install = (agent: string) =>
  `Install ${agent} and reopen Gatekeeper to start a conversation.`;
const readSuggestions = catalogReader<{ preparing?: string; questions?: string[] }>("suggest");
const sparkle = glyph("M10 4Q11 12 18 13Q11 14 10 22Q9 14 2 13Q9 12 10 4ZM19 2v6m-3-3h6");
const honeycomb = `<svg class="ask-progress" viewBox="-54 -54 108 108" aria-hidden="true">
  <use href="#cell" x="-34"/><use href="#cell" x="-17" y="-29"/><use href="#cell" x="17" y="-29"/>
  <use href="#cell" x="34"/><use href="#cell" x="17" y="29"/><use href="#cell" x="-17" y="29"/>
  <use href="#cell"/></svg>`;
const failed = "Changes couldn’t be saved. Try again.";
// The agent the person chose in the menu, for every connection. Nothing else sets it.
let chosen: string | undefined;
type Conversation = {
  id: string;
  agent: string;
  title: string | null;
  question?: string | null;
  lastQuestion?: string | null;
  share: boolean;
  at: number;
  replying: boolean;
  waiting: number;
  current: boolean;
};
type Page = {
  agents: Record<string, string>;
  conversations: Conversation[];
  more: boolean;
  preparing?: string;
};
type Open = { conversation: Conversation; messages: Message[]; more: boolean };
export type Draft = {
  text: string;
  thread?: boolean;
  prompt?: boolean;
  top?: number;
  original?: string;
  /** Who a question not yet sent was written to, in a new conversation. */
  agent?: string;
  share?: boolean;
  sending?: boolean;
  tried?: string;
  unconfirmed?: string;
  awaitingList?: boolean;
};
export const uncertain =
  "Delivery couldn’t be confirmed. Check your conversations before sending again.";

function waitingDraft(drafts: Map<string, Draft>, fresh: string) {
  for (const [key, draft] of drafts)
    if (key.startsWith(`${fresh}/unsent/`) && !draft.awaitingList) return { key, draft };
}

export function keepFirst(
  drafts: Map<string, Draft>,
  fresh: string,
  id: string,
  sent: Draft,
  text: string,
  lost: boolean,
) {
  // A list can confirm the first use of an ID, never a later edit or an unsent field.
  const first = sent.tried !== id;
  if (lost) sent.tried = id;
  sent.unconfirmed = lost && (!sent.text || sent.text === text) ? id : undefined;
  if (drafts.get(fresh) === sent) return;
  sent.text ||= text;
  sent.awaitingList = first && !!sent.unconfirmed;
  drafts.set(`${fresh}/unsent/${id}`, sent);
}

export function checkFirst(drafts: Map<string, Draft>, fresh: string) {
  // Only a list started after the lost reply can settle it.
  const waiting = [...drafts].filter(
    ([key, saved]) => saved.awaitingList && key.startsWith(`${fresh}/unsent/`),
  );
  return (items: Pick<Conversation, "id">[]) => {
    for (const [key, saved] of waiting) {
      if (drafts.get(key) !== saved || !saved.awaitingList) continue;
      // A page missing the ID proves nothing. Keep the delivery warning on the draft.
      delete saved.awaitingList;
      if (items.some((c) => c.id === saved.unconfirmed)) drafts.delete(key);
    }
  };
}

export function openDraft(drafts: Map<string, Draft>, fresh: string, id?: string): Draft {
  const key = id ? `${fresh}/${id}` : fresh;
  let saved = drafts.get(key);
  if (!id && !saved?.sending && !saved?.text) {
    const held = waitingDraft(drafts, fresh);
    if (held) {
      drafts.delete(held.key);
      if (saved?.share === false) held.draft.share = false;
      saved = held.draft;
    }
  }
  // A first question in flight belongs to the conversation it will create.
  const draft = saved && (id || !saved.sending) ? saved : { text: "" };
  if (!id && !draft.text.trim()) {
    delete draft.thread;
    delete draft.prompt;
  }
  drafts.set(key, draft);
  return draft;
}

export function startConversation(
  drafts: Map<string, Draft>,
  fresh: string,
  id: string,
  sent: Draft,
) {
  if (drafts.get(fresh) === sent) drafts.delete(fresh);
  drafts.set(`${fresh}/${id}`, sent);
}

export function sentDraft(sent: Draft, text: string) {
  if (sent.text !== text) return;
  sent.text = sent.original ?? "";
  delete sent.original;
}
const present = (states: Page["agents"]) =>
  Object.keys(askAgents).filter((id) => (states[id] ?? "notFound") !== "notFound");
export function nextAgent(
  states: Page["agents"],
  chosen: string | undefined,
  latest: Pick<Conversation, "agent" | "current">[],
) {
  const there = present(states);
  if (chosen && there.includes(chosen)) return chosen;
  return latest.find((c) => c.current && there.includes(c.agent))?.agent ?? there[0];
}
const title = (c: Conversation) => c.title || c.question || "Conversation";
const pending = (n: number) => (n === 1 ? "Pending approval" : `${n} pending approval`);
const ask = <T>(action: string, input: object) =>
  window.__TAURI__.core.invoke("shell", {
    action: "ask",
    input: { action, ...input },
  }) as Promise<T>;

function row(c: Conversation, active: boolean) {
  const date = new Date(c.at);
  const when =
    date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
      : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const meta = c.waiting
    ? pending(c.waiting)
    : c.replying
      ? "Thinking…"
      : (c.lastQuestion ?? unavailable);
  return `<div class="chat-row"><button type="button" class="ix-row ask-row-item" data-open="${esc(c.id)}" aria-current="${active}">
    <span class="ix-mark">${c.waiting || c.replying ? clockIcon : messageIcon}</span><span class="ix-main"><span class="ix-title">${esc(title(c))}</span><span class="ix-meta">${esc(meta)}</span></span><span class="ix-side">${when}</span></button>
    <button type="button" class="plain row-menu" data-more="${esc(c.id)}" aria-haspopup="dialog" aria-label="Actions for ${esc(title(c))}">${moreIcon}</button></div>`;
}

/** A small dialog that stays near its button. */
function popover(button: HTMLButtonElement, label: string, html: string) {
  const d = document.createElement("dialog");
  d.className = "mode-sheet conversation-menu";
  d.setAttribute("aria-label", label);
  d.innerHTML = html;
  document.body.append(d);
  d.onclose = () => {
    d.remove();
    button.focus({ preventScroll: true });
  };
  showDialog(d);
  const rect = button.getBoundingClientRect();
  const left = button.matches(".sharing") ? rect.left : rect.right - d.offsetWidth;
  d.style.left = `${Math.max(8, Math.min(innerWidth - d.offsetWidth - 12, left))}px`;
  d.style.top = `${Math.max(
    8,
    rect.bottom + 6 + d.offsetHeight <= innerHeight - 8
      ? rect.bottom + 6
      : rect.top - d.offsetHeight - 6,
  )}px`;
  return d;
}

function menu(
  button: HTMLButtonElement,
  c: Conversation,
  removed: () => void,
  refresh: () => void,
) {
  const d = popover(
    button,
    "Conversation actions",
    `<button class="plain" data-rename>${pencilIcon}Rename</button>
    <button class="plain remove" data-delete ${c.waiting ? "disabled" : ""}>Delete conversation</button>${c.waiting ? "<p>Finish or stop the request first.</p>" : ""}`,
  );
  d.querySelector<HTMLButtonElement>("[data-rename]")!.onclick = () => {
    d.innerHTML = `<form class="rename"><label>Conversation name<input maxlength="60" required value="${esc(title(c))}"></label><button class="plain" type="submit">Save</button><p role="status" hidden></p></form>`;
    const input = d.querySelector("input")!;
    input.focus();
    input.select();
    d.querySelector("form")!.onsubmit = async (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      try {
        await ask("rename", { conversationId: c.id, title: input.value.trim() });
        d.close();
        refresh();
      } catch {
        const note = d.querySelector("p")!;
        note.hidden = false;
        note.textContent = failed;
      }
    };
  };
  d.querySelector<HTMLButtonElement>("[data-delete]")!.onclick = async () => {
    if (c.waiting) return;
    d.close();
    if (
      !(await confirmChange(
        "Delete conversation?",
        "This removes the conversation. Requests and results stay in Audit Trail.",
        "Delete conversation",
      ))
    )
      return;
    try {
      await ask("delete", { conversationId: c.id });
      removed();
    } catch {
      button
        .closest(".chat-row")
        ?.insertAdjacentHTML(
          "beforeend",
          '<p class="source-note" role="status">The conversation couldn’t be deleted.</p>',
        );
    }
    refresh();
  };
}

// The conversation last open on each connection, so that coming back to it finds the same one.
const opened = new Map<string, Conversation>();
// Requests already brought in front of the person. None of them is brought twice.
const offered = new Set<string>();
// One clock for the window. `look` belongs to the connection that showed Ask last.
let clock: ReturnType<typeof absence> | undefined;
let look: () => void;

export function conversations(
  profile: Profile,
  list: HTMLElement,
  root: HTMLElement,
  pane: HTMLElement,
  drafts: Map<string, Draft>,
  card: CardFactory,
  read: ReadResult,
  showQueue: (id?: string) => void,
  changed: (requestId?: string, sharedAt?: number) => void,
) {
  const frame = pane.closest<HTMLElement>("#inbox")!;
  const layout = new ResizeObserver(() => settle());
  const { profileId, destinationRevision, activation } = profile;
  const fresh = `${profileId}/${destinationRevision}`;
  const foot = document.createElement("div");
  foot.className = "foot";
  const bar = document.createElement("div");
  bar.className = "live-bar";
  bar.innerHTML = `<button class="plain" data-newtext hidden>New text below ${chevronDown}</button><span class="working">${honeycomb}<span data-speaking role="status"></span></span><button class="btn stop" data-stopreply><span class="sq"></span>Stop reply</button>`;
  const below = bar.querySelector<HTMLButtonElement>("[data-newtext]")!;
  const stop = bar.querySelector<HTMLButtonElement>("[data-stopreply]")!;
  const jump = document.createElement("button");
  jump.className = "plain to-wait";
  const composer = document.createElement("div");
  composer.className = "compose";
  composer.innerHTML = `<p class="notice" role="status" hidden></p>
    <div class="ask-field"><textarea rows="1" maxlength="40000" aria-label="Message"></textarea>
    <span class="agent-slot"></span>
    <button class="btn approve" type="button" aria-label="Send" title="Send" data-ask-send data-gesture="ask-send">${sendIcon}</button></div>
    <div class="send-info"><label class="share-control alerts">${switchInput("shareResults", "Share results", true)}<span></span></label></div>
    <div class="edit-note" hidden>Send as a new message<button type="button" class="plain" data-cancel>Cancel</button></div>`;
  const field = composer.querySelector("textarea")!;
  const slot = composer.querySelector<HTMLElement>(".agent-slot")!;
  const send = composer.querySelector<HTMLButtonElement>("[data-ask-send]")!;
  const toggle = composer.querySelector<HTMLInputElement>(".switch")!;
  toggle.dataset.gesture = "ask-share";
  const edit = composer.querySelector<HTMLElement>(".edit-note")!;
  const error = composer.querySelector<HTMLElement>(".notice")!;
  const schema = document.createElement("button");
  schema.className = "plain";
  schema.dataset.schema = "";
  schema.setAttribute("aria-haspopup", "dialog");
  schema.innerHTML = `${sparkle}Enable Schema access to get suggested questions`;
  const questions = document.createElement("div");
  questions.className = "questions";
  const offers = document.createElement("div");
  questions.append(schema, offers);
  let suggestions: "reading" | "preparing" | "done" | undefined;
  // As the service last said it, whatever the screen still shows.
  let preparing = false;
  const more = document.createElement("button");
  more.className = "plain";
  more.textContent = "Show earlier messages";
  let pages = 1,
    items: Conversation[] = [],
    previous = "",
    listDue = true;
  let states: Page["agents"] = {};
  let active = opened.get(fresh);
  const found = () => present(states);
  const agent = () => active?.agent ?? draft.agent ?? "codex-cli";
  // A question names its agent, so a new one waits until the host has looked for them.
  const looking = () => !active && !Object.keys(states).length;
  // The host has looked, and this one is not there.
  const missing = () => states[agent()] === "notFound";
  let view: ReturnType<typeof thread> | undefined;
  let draft: Draft = { text: "" };
  let rows: Review[] = [];
  let epoch = 0,
    sharing = false,
    sharingOne = false,
    composing = false;
  let unread: Arrival | undefined;
  let loading = false,
    older = false,
    first: number | undefined;
  // Whether `active` says what the service last answered.
  let known = false;
  const visible = () => !list.hidden && list.isConnected && !!view;
  const focus = () => field.focus({ preventScroll: true });
  const say = (text = "") => {
    error.hidden = !text;
    setText(error, text);
  };
  // Only `move` writes the scroll, so that a change nobody asked for keeps what the person looks
  // at in place. The whole rule is in packages/ui/DESIGN.md, Queue, Ask and Audit Trail.
  type Held = { node: Element; side: "top" | "bottom"; at: number };
  let held: Held[] = [];
  // Where the scroll was left, or glides to, and where the cards last saw it.
  let at = 0,
    seen = 0;
  let atEnd = true;
  // WebKit scrolls by whole pixels. What a move could not do is left to the next one.
  let lag = 0;
  let gliding: ReturnType<typeof setTimeout> | undefined;
  let decided: HTMLElement | undefined;
  let unfolded: { button: Element; top: number } | undefined;
  const limit = () => Math.max(0, pane.scrollHeight - pane.clientHeight);
  const within = (to: number) => Math.max(0, Math.min(limit(), to));
  const edge = (node: Element, side: Held["side"] = "top") =>
    node.getBoundingClientRect()[side] - pane.getBoundingClientRect().top;
  const inView = (node: Element) => edge(node, "bottom") > 0 && edge(node) < pane.clientHeight;
  function mark() {
    if (!gliding) at = within(pane.scrollTop);
    pane.toggleAttribute("data-scrolled", pane.scrollTop > 0);
    // By its foot: a finding that arrives above the statement then moves neither it nor Approve.
    const waiting = (view?.pending ?? []).filter(inView);
    const node =
      waiting[0]?.closest("[data-request]") ??
      (decided?.isConnected && inView(decided)
        ? decided
        : [...root.querySelectorAll(".user, .answer > :not(.speaker)")].find(inView));
    const place = (node: Element, side: Held["side"]) => ({
      node,
      side,
      at: edge(node, side) + pane.scrollTop,
    });
    held = waiting.map((card) => place(card, "bottom"));
    if (node) held.push(place(node, "top"));
  }
  // `scrolled` is how far the person already scrolled. `own` counts this move as theirs too.
  function move(to: number, { scrolled = 0, own = false, smooth = false } = {}) {
    const from = pane.scrollTop;
    if (to < 0) {
      root.style.marginTop = `${Number.parseFloat(getComputedStyle(root).marginTop) - to}px`;
      to = 0;
    }
    // A card that shrinks at the end leaves its room to the reply, or everything above would drop.
    const short = to - limit();
    if (short > 0) root.style.minHeight = `${root.offsetHeight + short}px`;
    clearTimeout(gliding);
    gliding = undefined;
    if (
      smooth &&
      !view?.pending.length &&
      Math.abs(to - pane.scrollTop) > 1 &&
      matchMedia("(prefers-reduced-motion: no-preference)").matches
    ) {
      at = to;
      // The scroll event of the last pixel can be missing.
      gliding = setTimeout(rest, 1000);
      pane.scrollTo({ top: to, behavior: "smooth" });
    } else {
      if (pane.scrollTop !== to) pane.scrollTop = to;
      lag = Math.abs(to - pane.scrollTop) < 1 ? to - pane.scrollTop : 0;
    }
    placed(scrolled + (own ? pane.scrollTop - from : 0));
  }
  function placed(scrolled: number) {
    view?.place(scrolled);
    seen = pane.scrollTop;
    mark();
    indicator();
  }
  function settle(result?: HTMLElement) {
    if (!active || !view || !pane.clientHeight) return;
    if (loading) return view.place();
    // The browser itself pulls the scroll back when the content gets shorter.
    const pulled = at > limit() + 0.5 && pane.scrollTop >= limit() - 1;
    const scrolled = pulled ? 0 : pane.scrollTop - seen;
    if (scrolled < 0 && !gliding) atEnd = false;
    const waiting = view.pending;
    const place =
      held.find((h) => waiting.includes(h.node as HTMLElement)) ??
      held.find((h) => h.node === decided) ??
      held.find((h) => h.node.isConnected);
    const shift = lag + (place ? edge(place.node, place.side) + pane.scrollTop - place.at : 0);
    const follow = atEnd && !root.querySelector(".review-slot");
    if (follow && !decided) return move(limit(), { scrolled, smooth: !!gliding });
    if (pulled || Math.abs(shift) > 0.5)
      move((gliding || pulled ? at : pane.scrollTop) + shift, { scrolled, smooth: !!gliding });
    else {
      lag = shift;
      placed(scrolled);
    }
    if (!decided || waiting.some(inView)) return;
    if (result === decided) {
      reveal(decided);
      // The result can now fit at the end even if the request filled the pane.
      atEnd = endInView();
    } else if (follow) {
      const to = Math.min(limit(), pane.scrollTop + edge(decided) - 8);
      if (to > pane.scrollTop) move(to);
    }
  }
  function reveal(node: Element) {
    const top = edge(node);
    const over = edge(node, "bottom") + 8 - pane.clientHeight;
    const by = top < 0 ? top - 8 : over > 0 ? Math.min(over, top - 8) : 0;
    if (by) move(within(pane.scrollTop + by));
  }
  const around: Fold = (button, content, toggle) => {
    const opening = content.hidden;
    const request = button.closest(".review-slot");
    const top = edge(button);
    const back = unfolded?.button === button ? unfolded.top : top;
    decided = undefined;
    toggle();
    if (request && !opening) {
      unfolded = undefined;
      move(within(pane.scrollTop + edge(button) - back), { own: true });
      reveal(request);
      atEnd = endInView(at);
      return;
    }
    move(pane.scrollTop + edge(button) - top, { own: true });
    const bar = request?.querySelector<HTMLElement>(".dbar")?.offsetHeight ?? 0;
    const over = edge(content, "bottom") + bar + 8 - pane.clientHeight;
    const to = !opening
      ? back
      : over > 0
        ? Math.max(request ? 8 : Math.min(8, top), top - over)
        : top;
    unfolded = opening ? { button, top } : undefined;
    move(pane.scrollTop + top - to, { own: true, smooth: true });
    atEnd = !opening && endInView(at);
  };
  // The end of the content, whatever room a card left under it.
  const endInView = (scroll = pane.scrollTop, end = root.lastElementChild) =>
    !end || edge(end, "bottom") + pane.scrollTop - scroll <= pane.clientHeight + 4;
  // The room added above does not come back with the conversation.
  const kept = () => pane.scrollTop - (Number.parseFloat(root.style.marginTop) || 0);
  function rest() {
    const arrived = gliding && Math.abs(pane.scrollTop - at) < 1;
    clearTimeout(gliding);
    gliding = undefined;
    // The room a card left goes as soon as it is out of view.
    const room = Number.parseFloat(root.style.minHeight);
    if (room) root.style.minHeight = `${Math.max(0, room - limit() + pane.scrollTop)}px`;
    const ended = endInView();
    if (!arrived) atEnd = !unfolded && ended;
    if (ended) unread = undefined;
    draft.top = atEnd ? undefined : kept();
    lag = 0;
    seen = pane.scrollTop;
    mark();
    indicator();
  }
  function end(fromNewText = false) {
    root.style.minHeight = root.style.marginTop = "";
    decided = unfolded = undefined;
    const first = fromNewText && unread;
    unread = undefined;
    if (first) {
      if (document.activeElement === below) {
        root.tabIndex = -1;
        root.focus({ preventScroll: true });
      }
      indicator();
    }
    const line = first && unreadLine(first);
    const top = pane.getBoundingClientRect().top;
    // Keep the first unread line below the fade unless the reader has passed it.
    const to = line && line.bottom > top ? within(pane.scrollTop + line.top - top - 24) : limit();
    // The last line can be visible even when the jump stops short of the end.
    atEnd = to === limit();
    // A jump to new text can also bring Approve under the pointer. Let the card hold it.
    move(to, { own: !fromNewText, smooth: fromNewText });
  }
  const resize = () => {
    const top = pane.scrollTop,
      left = limit() - top;
    field.style.height = "auto";
    field.style.height = `${Math.min(84, field.scrollHeight)}px`;
    if (active && !loading) move(within(atEnd ? limit() - left : top), { own: true });
  };
  const offscreen = () =>
    view?.pending.length ? outside(pane.getBoundingClientRect(), view.pending) : undefined;
  function indicator() {
    const live = !!active?.replying;
    below.hidden = !unread;
    stop.hidden = !live;
    bar.hidden = !active || (!live && below.hidden);
    setText(
      bar.querySelector("[data-speaking]"),
      !live
        ? ""
        : view?.last?.tool === "submit_query"
          ? "Writing SQL…"
          : view?.last?.parts?.length
            ? "Writing reply…"
            : "Thinking…",
    );
    const wait = offscreen();
    jump.hidden = !wait;
    if (unread && !root.querySelector(".review-slot")) {
      // Cover just the unfinished line above the strip. A full line still belongs to the reader.
      const { bottom, left, width } = pane.getBoundingClientRect();
      const p = document
        .elementFromPoint(left + width / 2, bottom - 2)
        ?.closest(".answer > p, .user p");
      let cut = 0;
      if (p && root.contains(p) && p.getBoundingClientRect().bottom > bottom) {
        const style = getComputedStyle(p);
        const height = Number.parseFloat(style.lineHeight);
        const shown = bottom - p.getBoundingClientRect().top - Number.parseFloat(style.paddingTop);
        cut = Math.max(0, shown % height);
      }
      bar.style.setProperty("--cut", `${cut}px`);
    }
    jump.classList.toggle("down", !!wait?.below);
    if (wait && jump.dataset.count !== String(wait.count)) {
      jump.dataset.count = String(wait.count);
      jump.innerHTML = clockIcon + pending(wait.count) + chevronLeft;
    }
  }
  const prompt = document.createElement("div");
  prompt.className = "ask-prompt";
  prompt.innerHTML = '<span></span><button type="button" class="plain">Cancel</button>';
  prompt.querySelector("button")!.onclick = cancelConnection;
  const empty = document.createElement("div");
  empty.className = "pane-empty-host";
  empty.innerHTML = paneEmptyHtml(vignette(messageIcon), "New conversation");
  function emptyThread() {
    root.className = "messages";
    root.replaceChildren();
    root.setAttribute("role", "log");
    root.setAttribute("aria-label", "New conversation");
    root.before(empty);
    pane.after(foot);
    foot.replaceChildren(composer);
    resize();
  }
  function cancelConnection() {
    delete draft.prompt;
    prompt.remove();
    focus();
  }
  function requestConnection() {
    if (!active && !draft.thread) {
      draft.thread = true;
      emptyThread();
    }
    draft.prompt = true;
    controls();
    focus();
  }
  let access: Profile["window"];
  function controls() {
    const changed = access !== profile.window;
    access = profile.window;
    const blocked = !access || !!access.needs;
    if (access) composer.dataset.window = JSON.stringify(access);
    else delete composer.dataset.window;
    if (!blocked && draft.prompt) {
      delete draft.prompt;
      if (prompt.contains(document.activeElement) || document.activeElement === document.body)
        focus();
    }
    if (!draft.prompt) prompt.remove();
    else if (changed || !prompt.isConnected) {
      const focused = prompt.contains(document.activeElement);
      prompt.querySelector(".connect")?.remove();
      prompt.append(
        connectionAction(profile, prompt.querySelector("span")!, "Connect to send this message."),
      );
      prompt.classList.toggle("refused", access?.needs === "edit");
      field.parentElement!.before(prompt);
      if (focused) focus();
    }
    questions.hidden = blocked || !!draft.thread;
    schema.hidden = !!active || profile.settings.schemaAccess || missing() || looking();
    if (changed || questions.hidden || !profile.settings.schemaAccess || missing()) {
      suggestions = undefined;
      offers.replaceChildren();
    }
    send.disabled =
      !!draft.sending ||
      (!!active?.replying && !active.waiting) ||
      missing() ||
      looking() ||
      active?.current === false;
    const choice = slot.querySelector("button");
    if (choice) choice.disabled = !!draft.sending;
    toggle.disabled = sharing || !!draft.sending || active?.current === false;
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-ask-retry], .suggest"))
      button.disabled = send.disabled || sharing;
    for (const button of root.querySelectorAll<HTMLButtonElement>("button.sharing"))
      button.disabled = sharingOne || missing();
    if (!sharing) toggle.checked = active?.share ?? draft.share ?? true;
    edit.hidden = draft.original === undefined;
    indicator();
  }
  function listRows(hasMore: boolean) {
    const html = `<button type="button" class="plain new-q" data-new>${pencilIcon}New conversation</button>
      ${items.length ? groupHeadHtml("Conversations", 0) + items.map((c) => row(c, c.id === active?.id)).join("") : emptyListHtml("ask", vignette)}
      ${hasMore ? '<button class="plain" data-older>Show more</button>' : ""}`;
    if (previous === html) return;
    previous = html;
    const focused = list.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : null;
    const key = focused?.dataset;
    list.innerHTML = html;
    if (key) {
      const selector = key.open
        ? `[data-open="${CSS.escape(key.open)}"]`
        : key.more
          ? `[data-more="${CSS.escape(key.more)}"]`
          : key.older !== undefined
            ? "[data-older]"
            : "[data-new]";
      list.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    }
  }
  function hide() {
    epoch++;
    if (view && active && !loading && pane.clientHeight)
      draft.top = endInView() ? undefined : kept();
    pane.onscroll = null;
    delete pane.dataset.scrolled;
    clearTimeout(gliding);
    gliding = decided = unfolded = undefined;
    held = [];
    root.style.minHeight = root.style.marginTop = "";
    delete frame.dataset.loading;
    layout.disconnect();
    view?.destroy();
    view = undefined;
    root.className = "queue";
    root.removeAttribute("role");
    root.removeAttribute("aria-label");
    root.removeAttribute("tabindex");
    root.removeAttribute("aria-busy");
    composer.remove();
    empty.remove();
    prompt.remove();
    bar.remove();
    foot.remove();
    questions.remove();
    offers.replaceChildren();
    suggestions = undefined;
    more.remove();
  }
  function open(c?: Conversation, focusField = true) {
    hide();
    active = c;
    if (c) opened.set(fresh, c);
    else opened.delete(fresh);
    first = undefined;
    loading = !!c;
    // Where a statement stands now is not where the person will read it.
    if (c) frame.dataset.loading = "true";
    atEnd = true;
    unread = undefined;
    older = composing = sharing = sharingOne = false;
    draft = openDraft(drafts, fresh, c?.id);
    // Only what is written keeps its agent.
    if (!c && !draft.text) draft.agent = nextAgent(states, chosen, items);
    view = thread(root, profile, agent(), card, read, () => showQueue(), around, settle);
    frame.dataset.show = "detail";
    root.className = c ? "messages" : "ask-home";
    pane.scrollTop = 0;
    if (c) {
      root.setAttribute("role", "log");
      root.setAttribute("aria-label", title(c));
      pane.after(bar, foot);
      layout.observe(root);
      layout.observe(pane);
      foot.replaceChildren(jump, composer);
    } else if (draft.thread && !missing()) {
      emptyThread();
    } else {
      root.innerHTML = `${vignette(missing() ? terminalIcon : messageIcon)}<h1>Ask about ${esc(profile.name)}</h1>`;
      if (missing())
        root.insertAdjacentHTML("beforeend", `<p class="notice">${install("an agent")}</p>`);
      else root.append(composer, questions);
    }
    Object.assign(composer.dataset, {
      conversationId: c?.id ?? crypto.randomUUID(),
      profileId,
      destinationRevision,
    });
    composer.toggleAttribute("data-new", !c);
    composer.classList.toggle("looking", looking());
    const name = askAgents[agent()];
    const mark = askMark(agent());
    // With one agent there is nothing to choose.
    slot.innerHTML = looking()
      ? ""
      : found().length > 1
        ? `<button type="button" class="plain choose-agent" data-agent="${agent()}" aria-haspopup="dialog">${mark}<span>${name}</span>${chevronDown}</button>`
        : `<span class="choose-agent" data-agent="${agent()}">${mark}<span>${name}</span></span>`;
    const label = `Share ${c ? "future " : ""}results with ${name}`;
    toggle.setAttribute("aria-label", label);
    toggle.nextElementSibling!.innerHTML = looking() ? "" : `${label} ${mark}`;
    field.placeholder = c ? `Message ${name}…` : `Ask about ${profile.database}…`;
    field.value = draft.text;
    field.disabled = c?.current === false || missing();
    say(
      c?.current === false
        ? "This connection changed. Start a new conversation."
        : missing()
          ? install(name)
          : draft.unconfirmed
            ? uncertain
            : "",
    );
    resize();
    controls();
    if (
      focusField ||
      (document.activeElement?.id !== "tabAsk" &&
        frame.querySelector<HTMLElement>(".pane-back")?.offsetWidth)
    )
      focus();
    pane.onscroll = () => {
      if (loading || !active || !pane.clientHeight) return;
      if (pane.scrollTop === seen) return indicator();
      if (at > limit() + 0.5) return settle();
      const step = pane.scrollTop - seen;
      const toward = step * (at - seen) > 0;
      placed(step);
      if (gliding && toward && Math.abs(pane.scrollTop - at) >= 1) return;
      if (!gliding) decided = unfolded = undefined;
      rest();
    };
    void refresh();
  }
  function paint(current: Review[]) {
    rows = current;
    const before = view?.pending ?? [];
    const watched = before.filter(inView);
    view?.paint(rows);
    if (active && view) {
      const done = watched.find((card) => !view!.pending.includes(card));
      if (done) decided = done.closest<HTMLElement>("[data-request]") ?? undefined;
      settle();
      const fresh = view.pending.find((card) => !before.includes(card));
      if (fresh && atEnd && !loading && !watched.length) reveal(fresh);
    }
    controls();
  }
  async function suggest() {
    const windowAccess = profile.window;
    if (
      active ||
      draft.thread ||
      !windowAccess ||
      windowAccess.needs ||
      !profile.settings.schemaAccess ||
      looking() ||
      missing() ||
      !document.hasFocus()
    )
      return;
    const checkOnly = suggestions === "preparing";
    if (suggestions && !(checkOnly && !preparing)) return;
    const version = epoch;
    suggestions = "reading";
    // The catalog can be slow. Never make the composer or conversation refresh wait for it.
    const reply = await readSuggestions(profile, questions, { agent: agent(), checkOnly });
    if (
      version !== epoch ||
      windowAccess !== profile.window ||
      !profile.settings.schemaAccess ||
      suggestions !== "reading"
    )
      return;
    suggestions = reply?.preparing ? "preparing" : "done";
    offers.innerHTML = reply?.preparing
      ? `<p role="status">${honeycomb}${askAgents[reply.preparing]} is preparing questions…</p>`
      : (reply?.questions ?? []).map(suggestion).join("");
    controls();
    // Completion can reach the window ahead of the start reply.
    if (reply?.preparing) void refresh();
  }
  const stream = latest(async () => {
    if (!visible()) return;
    known = false;
    const version = epoch;
    const current = view!;
    const next: Conversation[] = [];
    const listing = listDue || !active || !found().length;
    const checked = listing && checkFirst(drafts, fresh);
    listDue = false;
    for (let i = 0; listing && i < pages; i++) {
      const prior = next.at(-1);
      const page = await ask<Page>("list", {
        profileId,
        activation,
        ...(prior && { before: { at: prior.at, id: prior.id } }),
      });
      if (version !== epoch) return;
      next.push(...page.conversations);
      if (!page.more || i + 1 === pages) {
        items = next;
        if (checked) checked(next);
        listRows(page.more);
        const look = () => `${agent()} ${missing()} ${looking()} ${found().length > 1}`;
        const before = look();
        states = page.agents;
        // Kept once set: a reply elsewhere does not change who a draft is for.
        if (!active && !looking() && (!draft.text || !draft.agent))
          draft.agent = nextAgent(states, draft.agent ?? chosen, items);
        if (
          before !== look() ||
          (!active &&
            !draft.text &&
            !draft.sending &&
            !composing &&
            frame.dataset.show === "detail" &&
            waitingDraft(drafts, fresh))
        )
          return open(active, document.activeElement === field);
        preparing = !!page.preparing;
        controls();
        void suggest();
        break;
      }
    }
    if (!active) {
      known = true;
      return controls();
    }
    const conversationId = active.id;
    const initial = !current.last;
    const from = current.last?.id;
    const page = await ask<Open>("open", { conversationId, ...(from && { from }) });
    if (version !== epoch) return;
    active = page.conversation;
    root.setAttribute("aria-label", title(active));
    root.setAttribute("aria-busy", String(active.replying));
    const messages = page.messages;
    if (older && first) {
      const earlier = await ask<Open>("open", { conversationId, before: first });
      if (version !== epoch) return;
      current.prepend(earlier.messages);
      first = earlier.messages[0]?.id;
      if (!earlier.more) {
        if (more === document.activeElement) {
          root.tabIndex = -1;
          root.focus({ preventScroll: true });
        }
        more.remove();
      }
      older = false;
      settle();
    }
    if (initial) {
      first = messages[0]?.id;
      if (page.more) {
        root.before(more);
      }
    }
    const grew = current.update(messages, active.current);
    if (unread && unreadStart(unread) === undefined) unread = undefined;
    paint(rows);
    // Reserve the strip before placing the result so it cannot cover the bottom of the card.
    const arriving = !loading && !unread && grew;
    const reserved = arriving && !endInView(at);
    if (reserved) unread = arriving;
    const ids = current.unresolved;
    while (ids.length) {
      const { requests } = await ask<{ requests: Entry[] }>("requests", {
        conversationId,
        ids: ids.slice(0, 64),
      });
      if (version !== epoch || !requests.length) break;
      await Promise.all(requests.map((entry) => current.resolve(entry)));
      if (version !== epoch) return;
      for (const entry of requests) ids.splice(ids.indexOf(entry.id), 1);
    }
    if (version !== epoch) return;
    current.update([], active.current);
    if (!loading) settle();
    else if (draft.top === undefined) end();
    else {
      atEnd = false;
      move(within(draft.top));
    }
    // A result can replace a taller request. The retry button alone is not new text.
    const tail = root.lastElementChild?.lastElementChild;
    if (endInView(at, tail?.matches(".continue") ? tail.previousElementSibling : tail))
      unread = undefined;
    // The person can use the strip while the result is loading.
    else if (arriving && (!reserved || unread)) {
      unread = arriving;
      root.querySelector("[data-reading-start]")?.removeAttribute("data-reading-start");
      if (!arriving.from) arriving.paragraph.setAttribute("data-reading-start", "");
    }
    loading = false;
    delete frame.dataset.loading;
    known = true;
    controls();
  });
  function refresh() {
    listDue = true;
    return stream();
  }
  const enable = (sending: boolean) =>
    confirmChange(
      `Enable Schema access for ${profile.name}?`,
      "Authorized agents can see table and column names, types and keys. Schema access includes no rows." +
        (sending
          ? ""
          : ` ${askAgents[agent()]} will use table and column names to suggest questions.`),
      sending ? "Enable and send" : "Enable",
      "Not now",
      sending ? "ask-enable" : undefined,
    );
  schema.onclick = async () => {
    if (await enable(false)) {
      try {
        await saveSettings(profile, { schemaAccess: true });
        controls();
        void suggest();
        changed();
      } catch {
        say(failed);
      }
    }
    focus();
  };
  async function submit(retry = false, suggested?: string) {
    const text =
      suggested ?? (retry ? root.querySelector("[data-retry-source]")?.textContent : field.value);
    if (suggested && !profile.settings.schemaAccess) return;
    if (!text?.trim() || send.disabled || composing || sharing || (retry && !view?.retry))
      return focus();
    const windowAccess = profile.window;
    if (!windowAccess || windowAccess.needs) return requestConnection();
    const version = epoch,
      sent = draft;
    const conversationId = composer.dataset.conversationId!;
    const starting = !active;
    const enableSchema = starting && !profile.settings.schemaAccess;
    if (enableSchema && !(await enable(true))) return focus();
    if (version !== epoch || sent.sending || profile.window !== windowAccess) return;
    const share = toggle.checked;
    sent.sending = true;
    let outcome: "lost" | "refused" | "accepted" = "lost";
    say();
    controls();
    try {
      const reply = await ask<{ busy?: boolean; schemaAccess?: false }>("send", {
        window: windowAccess,
        profileId,
        destinationRevision,
        conversationId,
        agent: agent(),
        text,
        ...(starting && { share }),
        ...(enableSchema && { enableSchema }),
      });
      outcome = reply.busy || reply.schemaAccess === false ? "refused" : "accepted";
      if (reply.busy) {
        if (version === epoch && suggested) {
          if (sent.text) return view?.refused("suggestion");
          field.value = sent.text = suggested;
          resize();
        }
        if (version === epoch && (retry || field.value.trim())) {
          view?.refused(retry ? "question" : "draft");
          end();
        }
        return;
      }
      if (reply.schemaAccess === false) {
        if (version === epoch) say(failed);
        return;
      }
      delete sent.unconfirmed;
      delete sent.thread;
      delete sent.prompt;
      if (!retry) sentDraft(sent, text);
      delete sent.top;
      if (starting) startConversation(drafts, fresh, conversationId, sent);
      if (version !== epoch) return;
      if (starting)
        open({
          id: conversationId,
          agent: agent(),
          title: null,
          question: text.slice(0, 80),
          at: Date.now(),
          share,
          waiting: 0,
          current: true,
          replying: true,
        });
      else {
        view?.refused();
        root.querySelector("[data-reading-start]")?.removeAttribute("data-reading-start");
        active!.replying = true;
        field.value = sent.text;
        resize();
        end();
        focus();
      }
    } catch {
      if (version === epoch) say(uncertain);
    } finally {
      sent.sending = false;
      if (starting && outcome !== "accepted")
        keepFirst(drafts, fresh, conversationId, sent, text, outcome === "lost");
      if (enableSchema) {
        const profiles = (await window.__TAURI__.core
          .invoke("shell", { action: "profiles" })
          .catch(() => [])) as Profile[];
        const saved = profiles.find(
          (p) =>
            p.profileId === profileId &&
            p.destinationRevision === destinationRevision &&
            p.activation === activation,
        );
        if (saved) Object.assign(profile, saved);
      }
      controls();
      void refresh();
      changed();
    }
  }
  async function share(value: boolean) {
    if (sharing) return;
    toggle.checked = value;
    if (!active) {
      draft.share = value;
      return;
    }
    const version = epoch;
    sharing = true;
    toggle.disabled = true;
    try {
      await ask("share", { conversationId: active.id, share: value });
      if (version === epoch) {
        active.share = value;
        say();
      }
    } catch {
      if (version === epoch) say(failed);
    } finally {
      if (version === epoch) {
        sharing = false;
        controls();
        void refresh();
      }
    }
  }
  toggle.onclick = (e) => {
    if (e.isTrusted) void share(toggle.checked);
    else e.preventDefault();
  };
  toggle.onkeydown = (e) => {
    if (sendKey(e)) {
      e.preventDefault();
      void share(!toggle.checked);
    }
  };
  field.addEventListener("compositionstart", () => {
    composing = true;
  });
  field.addEventListener("compositionend", () => {
    composing = false;
  });
  field.oninput = () => {
    draft.text = field.value;
    if (!draft.text.trim()) view?.refused();
    resize();
    say();
  };
  field.onkeydown = (e) => {
    if (sendKey(e) && !composing) {
      e.preventDefault();
      void submit();
    }
  };
  slot.onclick = (e) => {
    const button = (e.target as Element).closest("button");
    if (!button) return;
    const choices = found().map((id) => {
      const current = id === agent();
      return `<button type="button" class="plain" data-choice="${id}" aria-pressed="${current}" ${current ? "autofocus" : ""}>${askMark(id)}${askAgents[id]}${current ? checkIcon : ""}</button>`;
    });
    const d = popover(
      button,
      "Conversation settings",
      `<b>${active ? "This conversation" : "New conversation"}</b><div class="choices">${choices.join("")}</div>${active ? "<p>Changing agents starts a new conversation.</p>" : ""}`,
    );
    d.onclick = (event) => {
      const id = (event.target as Element).closest<HTMLElement>("[data-choice]")?.dataset.choice;
      if (!id) return;
      const other = id !== agent();
      d.close();
      chosen = id;
      if (!other) return;
      const written = drafts.get(fresh);
      if (written && !written.sending) written.agent = id;
      open();
    };
  };
  send.onclick = (e) => {
    if (e.isTrusted || profile.window?.needs) void submit();
  };
  const cancel = () => {
    view?.refused();
    draft.text = draft.original ?? "";
    delete draft.original;
    field.value = draft.text;
    controls();
    resize();
    focus();
  };
  edit.querySelector("button")!.onclick = cancel;
  function shareResult(button: HTMLButtonElement) {
    const receipt = button.closest<HTMLElement>("[data-request]");
    const requestId = receipt?.dataset.request;
    if (!active?.current || !receipt || !requestId) return;
    const { id: conversationId, agent: who } = active;
    const version = epoch;
    const title = "Share this result";
    const d = popover(
      button,
      title,
      `<button class="plain" data-share-one data-gesture="ask-result">${sendIcon}${title}</button>`,
    );
    const action = d.querySelector("button")!;
    action.dataset.requestId = requestId;
    action.onclick = async () => {
      d.close();
      if (!button.isConnected || active?.id !== conversationId) return;
      sharingOne = true;
      controls();
      const notice = receipt.querySelector(".share-error");
      notice?.remove();
      let problem = failed;
      try {
        const reply = await ask<{ sharedAt?: number; busy?: boolean }>("shareResult", {
          profileId,
          destinationRevision,
          conversationId,
          requestId,
        });
        if (reply.sharedAt) {
          if (version === epoch) sharingOne = false;
          button.outerHTML = resultLabel(true, who);
          receipt.querySelector<HTMLElement>(".sharing")?.focus({ preventScroll: true });
          changed(requestId, reply.sharedAt);
          void refresh();
          return;
        }
        if (reply.busy) problem = busy(askAgents[who]);
      } catch {
        // A lost grant or a copy that no longer opens leaves the result private.
      }
      if (version === epoch) sharingOne = false;
      controls();
      button.focus({ preventScroll: true });
      receipt
        .querySelector(".line")
        ?.insertAdjacentHTML(
          "afterend",
          `<p class="notice share-error" role="status">${problem}</p>`,
        );
    };
  }
  root.onclick = (e) => {
    if (!(e.target instanceof Element)) return;
    const shareOne = e.target.closest<HTMLButtonElement>("button.sharing");
    if (shareOne) return shareResult(shareOne);
    if (e.target.closest("[data-edit]")) {
      view?.refused();
      draft.original ??= draft.text;
      field.value = draft.text = root.querySelector("[data-retry-source]")!.textContent ?? "";
      controls();
      resize();
      focus();
    }
    const button = e.target.closest<HTMLElement>("[data-ask-retry]");
    if (e.isTrusted && button) void submit(button.dataset.gesture === "ask-retry");
    const offer = e.target.closest<HTMLButtonElement>(".suggest");
    if (e.isTrusted && offer && !offer.disabled && offer.textContent)
      void submit(false, offer.textContent);
  };
  below.onclick = () => end(true);
  // In the middle, or from its first line if it is too tall.
  const middle = (node: Element) =>
    within(
      pane.scrollTop +
        Math.min(edge(node) - 8, (edge(node) + edge(node, "bottom") - pane.clientHeight) / 2),
    );
  jump.onclick = () => {
    const el = offscreen()?.section;
    if (!el) return;
    move(middle(el), { own: true });
    atEnd = endInView();
    el.focus({ preventScroll: true });
  };
  stop.onclick = async () => {
    if (!active?.replying) return;
    const version = epoch;
    const source = root.querySelector("[data-retry-source]")?.textContent;
    try {
      await ask("stop", { conversationId: active.id });
      if (version !== epoch) return;
      if (!draft.text && source && !view?.last?.parts?.length) {
        draft.original = "";
        field.value = draft.text = source;
        resize();
      }
      focus();
      void refresh();
    } catch {
      if (version === epoch) say("The reply couldn’t be stopped. Try again.");
    }
  };
  more.onclick = () => {
    older = true;
    void refresh();
  };
  list.onclick = (e) => {
    if (!(e.target instanceof Element)) return;
    const button = e.target.closest("button");
    if (!button) return;
    if (button.hasAttribute("data-new")) return open();
    if (button.hasAttribute("data-older")) {
      pages++;
      void refresh();
      return;
    }
    const c = items.find((row) => row.id === (button.dataset.open ?? button.dataset.more));
    if (!c) return;
    if (button.dataset.open) open(c);
    else
      menu(
        button,
        c,
        () => {
          drafts.delete(`${fresh}/${c.id}`);
          if (active?.id === c.id) open(undefined, false);
        },
        () => void refresh(),
      );
  };
  function back() {
    frame.dataset.show = "list";
    frame.querySelector<HTMLElement>('[aria-controls="listAsk"]')?.focus();
  }
  // Puts the oldest request in front of the person who comes back, unless they are writing here
  // or the agent is. Leaving Ask keeps the conversation, its position and its draft.
  function offer() {
    if (
      !visible() ||
      !clock?.away() ||
      !known ||
      looking() ||
      sharing ||
      sharingOne ||
      suggestions === "reading" ||
      (!active && preparing) ||
      active?.replying ||
      draft.text ||
      draft.original !== undefined ||
      draft.sending ||
      root.querySelector("[data-deny-input]") ||
      frame.closest("[inert]") ||
      document.querySelector("dialog[open]") ||
      getSelection()?.isCollapsed === false
    )
      return;
    const next = rows.find(needsPerson);
    if (!next || offered.has(next.id)) return;
    offered.add(next.id);
    const card = view?.request(next.id);
    if (!card) return showQueue(next.id);
    // It belongs to this conversation, so its card comes into view here.
    frame.dataset.show = "detail";
    if (!outside(pane.getBoundingClientRect(), [card])) return;
    // The person did not ask for it: Approve waits.
    move(middle(card));
    atEnd = endInView();
  }
  return {
    show() {
      look = () => {
        if (visible()) changed();
      };
      clock ??= absence(() => look());
      open(active, false);
    },
    hide,
    paint,
    // After a snapshot of the host.
    refresh: () => {
      if (visible() && profile.window !== access) controls();
      return refresh().then(offer);
    },
    // After a notice about a reply.
    notice: () => (document.hidden ? clock?.prepare() : stream()),
    back,
    escape() {
      if (draft.prompt) {
        cancelConnection();
        return true;
      }
      if (!edit.hidden) {
        cancel();
        return true;
      }
      if (
        frame.dataset.show !== "detail" ||
        !frame.querySelector<HTMLElement>(".pane-back")?.offsetWidth
      )
        return false;
      back();
      return true;
    },
  };
}
