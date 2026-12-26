import "./conversation.css";
import { escapeHtml as esc } from "../../ui/src/html";
import {
  checkIcon,
  chevronDown,
  chevronLeft,
  clockIcon,
  messageIcon,
  pencilIcon,
  sendIcon,
  terminalIcon,
} from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { groupHeadHtml } from "../../ui/src/render/inbox";
import { absence, needsPerson } from "./absence";
import { setText } from "./appearance";
import type { Entry } from "./history";
import { catalogReader } from "./permissions";
import { confirmChange, type Profile } from "./profile";
import { askAgents, askMark, sharing as resultLabel, vignette } from "./queue";
import { latest, sendKey } from "./readiness";
import type { Review } from "./review";
import { saveSettings } from "./settings";
import { showDialog } from "./sheet";
import {
  busy,
  type CardFactory,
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
  top?: number;
  original?: string;
  /** Who a question not yet sent was written to, in a new conversation. */
  agent?: string;
  share?: boolean;
  sending?: boolean;
};
export function sentDraft(sent: Draft, text: string) {
  if (sent.text !== text) return;
  sent.text = sent.original ?? "";
  delete sent.original;
}
const present = (states: Page["agents"]) =>
  Object.keys(askAgents).filter((id) => (states[id] ?? "notFound") !== "notFound");
/** Who a new conversation takes: the last one chosen, else the one of the latest conversation, else
 * the only one there. With two and neither used yet, nobody was chosen. */
export function nextAgent(
  states: Page["agents"],
  chosen: string | undefined,
  latest: Pick<Conversation, "agent">[],
) {
  const there = present(states);
  const wanted = [chosen, ...latest.map((c) => c.agent), there.length === 1 ? there[0] : undefined];
  return wanted.find((id) => id && there.includes(id));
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
    <button type="button" class="plain row-menu" data-more="${esc(c.id)}" aria-haspopup="dialog" aria-label="Actions for ${esc(title(c))}">•••</button></div>`;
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
  const layout = new ResizeObserver(() => {
    if (!active || !view) return;
    view.place();
    if (loading) return;
    if (!readingAbove && !root.querySelector(".review-slot")) end();
    else indicator();
  });
  const { profileId, destinationRevision } = profile;
  const fresh = `${profileId}/${destinationRevision}`;
  const foot = document.createElement("div");
  foot.className = "foot";
  const bar = document.createElement("div");
  bar.className = "live-bar";
  bar.innerHTML = `<button class="plain" data-newtext hidden>New text below ${chevronDown}</button><span data-speaking role="status"></span><button class="btn stop" data-stopreply><span class="sq"></span>Stop reply</button>`;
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
  const schema = document.createElement("div");
  schema.className = "schema-request";
  schema.innerHTML = 'Schema access is off.<button class="plain" data-schema>Enable</button>';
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
  // Who a new conversation takes here. Another connection can have its own.
  let usual: string | undefined;
  const found = () => present(states);
  const agent = () => active?.agent ?? draft.agent ?? usual ?? found()[0] ?? "codex-cli";
  // A question names its agent, so a new one waits until the host has looked for them.
  const looking = () => !active && !Object.keys(states).length;
  // The host has looked, and this one is not there.
  const missing = () => states[agent()] === "notFound";
  // What is written stays for the agent the field showed, even one nobody chose.
  const pin = () => {
    if (!active && draft.text && !looking()) draft.agent ??= agent();
  };
  let view: ReturnType<typeof thread> | undefined;
  let draft: Draft = { text: "" };
  let rows: Review[] = [];
  let epoch = 0,
    sharing = false,
    sharingOne = false,
    composing = false;
  let readingAbove = false,
    loading = false,
    unread = false,
    older = false,
    first: number | undefined;
  let settled = -1;
  // Whether `active` says what the service last answered.
  let known = false;
  const visible = () => !list.hidden && list.isConnected && !!view;
  const focus = () => field.focus({ preventScroll: true });
  const say = (text = "") => {
    error.hidden = !text;
    setText(error, text);
  };
  const resize = () => {
    const top = pane.scrollTop;
    field.style.height = "auto";
    field.style.height = `${Math.min(84, field.scrollHeight)}px`;
    if (!active || loading) return;
    if (readingAbove) pane.scrollTop = top;
    else end();
  };
  function end() {
    readingAbove = unread = false;
    indicator();
    pane.scrollTop = pane.scrollHeight;
    settled = pane.scrollTop;
    view?.place();
  }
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
    jump.classList.toggle("down", !!wait?.below);
    if (wait && jump.dataset.count !== String(wait.count)) {
      jump.dataset.count = String(wait.count);
      jump.innerHTML = clockIcon + pending(wait.count) + chevronLeft;
    }
  }
  function controls() {
    schema.hidden = !!active || profile.settings.schemaAccess || missing() || looking();
    if (!profile.settings.schemaAccess || missing()) {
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
    const html = `<button type="button" class="plain new-q" data-new>${pencilIcon}New conversation</button>${groupHeadHtml("Conversations", 0)}
      ${items.map((c) => row(c, c.id === active?.id)).join("") || '<p class="source-note">No conversations yet</p>'}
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
      draft.top = readingAbove ? pane.scrollTop : undefined;
    pane.onscroll = null;
    layout.disconnect();
    view?.destroy();
    view = undefined;
    root.className = "queue";
    root.removeAttribute("role");
    root.removeAttribute("aria-label");
    root.removeAttribute("tabindex");
    root.removeAttribute("aria-busy");
    composer.remove();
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
    settled = -1;
    older = readingAbove = unread = composing = sharing = sharingOne = false;
    const key = c?.id ?? fresh;
    const saved = drafts.get(key);
    draft = saved && (c || !saved.sending) ? saved : { text: "" };
    // Only what is written keeps its agent.
    if (!c && !draft.text) draft.agent = usual;
    drafts.set(key, draft);
    view = thread(root, profile, agent(), card, read, () => showQueue());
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
          : "",
    );
    resize();
    controls();
    if (focusField || frame.querySelector<HTMLElement>(".pane-back")?.offsetWidth) focus();
    pane.onscroll = () => {
      if (loading || !active || !pane.clientHeight) return;
      if (pane.scrollTop === settled) return indicator();
      view?.place(true);
      settled = -1;
      readingAbove = pane.scrollTop + pane.clientHeight < pane.scrollHeight - 4;
      if (!readingAbove) unread = false;
      draft.top = readingAbove ? pane.scrollTop : undefined;
      indicator();
    };
    void refresh();
  }
  function paint(current: Review[]) {
    rows = current;
    view?.paint(rows);
    controls();
  }
  async function suggest() {
    // The names of the tables go to its provider, so nobody gets them by default.
    const who = agent();
    if (
      active ||
      !profile.settings.schemaAccess ||
      who !== usual ||
      missing() ||
      !document.hasFocus()
    )
      return;
    const checkOnly = suggestions === "preparing";
    if (suggestions && !(checkOnly && !preparing)) return;
    const version = epoch;
    suggestions = "reading";
    // The catalog can be slow. Never make the composer or conversation refresh wait for it.
    const reply = await readSuggestions(profile, questions, { agent: who, checkOnly });
    if (version !== epoch || !profile.settings.schemaAccess || suggestions !== "reading") return;
    suggestions = reply?.preparing ? "preparing" : "done";
    offers.innerHTML = reply?.preparing
      ? `<p role="status">${askAgents[reply.preparing]} is preparing questions…</p>`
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
    listDue = false;
    for (let i = 0; listing && i < pages; i++) {
      const prior = next.at(-1);
      const page = await ask<Page>("list", {
        profileId,
        ...(prior && { before: { at: prior.at, id: prior.id } }),
      });
      if (version !== epoch) return;
      next.push(...page.conversations);
      if (!page.more || i + 1 === pages) {
        items = next;
        listRows(page.more);
        const look = () => `${agent()} ${missing()} ${looking()} ${found().length > 1}`;
        const before = look();
        states = page.agents;
        // Kept once set: a reply elsewhere does not change who a draft is for.
        if (Object.keys(states).length) {
          // A conversation of another database says nothing about this one.
          usual = nextAgent(
            states,
            chosen ?? usual,
            items.filter((c) => c.current),
          );
          if (!active)
            draft.agent = nextAgent(states, draft.agent, usual ? [{ agent: usual }] : []);
        }
        pin();
        if (before !== look()) return open(active, document.activeElement === field);
        preparing = !!page.preparing;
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
    const follow = loading || (!readingAbove && !root.querySelector(".review-slot"));
    const messages = page.messages;
    if (older && first) {
      const earlier = await ask<Open>("open", { conversationId, before: first });
      if (version !== epoch) return;
      const top = pane.scrollTop,
        height = pane.scrollHeight;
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
      pane.scrollTop = top + pane.scrollHeight - height;
      current.place();
    }
    if (initial) {
      first = messages[0]?.id;
      if (page.more) {
        root.before(more);
      }
    }
    if (current.update(messages, active.current) && !loading && (readingAbove || !follow))
      unread = true;
    paint(rows);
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
    if (loading && draft.top !== undefined) {
      pane.scrollTop = draft.top;
      current.place();
      readingAbove = true;
    } else if (follow && !readingAbove) end();
    loading = false;
    known = true;
    if (pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 4) unread = false;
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
  schema.querySelector("button")!.onclick = async () => {
    const who = agent();
    if (await enable(false)) {
      try {
        await saveSettings(profile, { schemaAccess: true });
        // The person has just read its name and agreed, for this connection.
        usual = who;
        controls();
        void refresh();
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
    const version = epoch,
      sent = draft;
    const conversationId = composer.dataset.conversationId!;
    const starting = !active;
    const enableSchema = starting && !profile.settings.schemaAccess;
    if (enableSchema && !(await enable(true))) return focus();
    if (version !== epoch || sent.sending) return;
    const share = toggle.checked;
    sent.sending = true;
    say();
    controls();
    try {
      const reply = await ask<{ busy?: boolean; schemaAccess?: false }>("send", {
        profileId,
        destinationRevision,
        conversationId,
        agent: agent(),
        text,
        ...(starting && { share }),
        ...(enableSchema && { enableSchema }),
      });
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
      if (!retry) sentDraft(sent, text);
      delete sent.top;
      if (starting) {
        if (drafts.get(fresh) === sent) drafts.delete(fresh);
        drafts.set(conversationId, sent);
      }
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
        active!.replying = true;
        field.value = sent.text;
        resize();
        end();
        focus();
      }
    } catch {
      if (version === epoch) say("The message couldn’t be sent. Try again.");
    } finally {
      sent.sending = false;
      if (enableSchema) {
        const profiles = (await window.__TAURI__.core
          .invoke("shell", { action: "profiles" })
          .catch(() => [])) as Profile[];
        const saved = profiles.find(
          (p) => p.profileId === profileId && p.destinationRevision === destinationRevision,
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
    pin();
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
      chosen = usual = id;
      if (!other) return void refresh();
      const written = drafts.get(fresh);
      if (written) written.agent = id;
      open();
    };
  };
  send.onclick = (e) => {
    if (e.isTrusted) void submit();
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
  below.onclick = end;
  jump.onclick = () => {
    const el = offscreen()?.section;
    el?.scrollIntoView({ block: "center" });
    el?.focus({ preventScroll: true });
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
          drafts.delete(c.id);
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
    card.scrollIntoView({ block: "center" });
    // Before the scroll event, which would pass for the person's own and skip the hold.
    view?.place();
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
    refresh: () => refresh().then(offer),
    // After a notice about a reply.
    notice: () => (document.hidden ? clock?.prepare() : stream()),
    back,
    escape() {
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
