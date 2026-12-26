// Plays an absence on a clock the page can move, and fails on what the person would lose.
import { desktop, later } from "./host";

const real = Date.now;
let ahead = 0;
Date.now = () => real() + ahead;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
function expect(ok: unknown, what: string) {
  if (ok) return;
  document.title = what;
  throw Error(what);
}
async function until(ready: () => unknown, what: string) {
  for (let i = 0; i < 60; i++) {
    if (ready()) return;
    await sleep(50);
  }
  expect(false, what);
}

let x = 0;
const move = () =>
  window.dispatchEvent(new PointerEvent("pointermove", { screenX: ++x, bubbles: true }));
// The person touches the mouse, then nothing for `ms`. The host tells the window to look again.
function leave(ms = 60_000) {
  ahead = 0;
  move();
  ahead = ms;
  later(() => {});
}
const inAsk = () => $('[aria-controls="listAsk"]')!.ariaSelected === "true";
async function stays(why: string) {
  await sleep(250);
  expect(inAsk(), `Left Ask: ${why}`);
}
const field = () => $<HTMLTextAreaElement>(".compose textarea")!;
function write(text: string) {
  field().value = text;
  field().dispatchEvent(new Event("input"));
}
const opened = () => $('#listQueue .pend[aria-current="true"]')?.dataset.row;
const waiting = () =>
  [...document.querySelectorAll<HTMLElement>("#listQueue .pend")].map((row) => row.dataset.row);
// Reads the statement to its end at once, so that only the hold can keep Approve disabled.
async function held() {
  const approve = $<HTMLButtonElement>("#queue .card [data-approve]")!;
  const sql = $("#queue .card .sql")!;
  approve.scrollIntoView({ block: "center" });
  sql.scrollTop = sql.scrollHeight;
  const section = approve.closest(".review-slot");
  if (section) section.scrollTop = section.scrollHeight;
  await sleep(500);
  expect(approve.disabled, "Approve came without its hold");
  await until(() => !approve.disabled, "Approve stayed disabled");
}

export async function play(stage: string) {
  let pane = $("#detailBody")!;
  await until(() => $(".messages .answer p"), "No conversation");
  await sleep(200);
  if (stage === "own") {
    // The oldest request belongs to this conversation, and its card is out of sight.
    pane.scrollTop = pane.scrollHeight;
    await sleep(900);
    const card = $(".turn:first-child .review-slot")!;
    const top = () => card.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    const hidden = () => top() + card.offsetHeight <= 0;
    expect(hidden(), "The card is already in sight");
    $(".turn:nth-child(2) [data-deny-open]")!.click();
    await until(() => $("[data-deny-input]"), "No note");
    pane.scrollTop = pane.scrollHeight;
    leave();
    await sleep(250);
    expect(hidden(), "The card came over a note");
    $("[data-deny-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    leave();
    await until(() => !hidden() && top() < pane.clientHeight, "The card stayed out of sight");
    expect(inAsk(), "Left the conversation of the request");
    await held();
    pane.scrollTop = pane.scrollHeight;
    leave();
    await sleep(250);
    expect(hidden(), "The same card came back twice");
    $(".to-wait")!.click();
  } else {
    await until(() => waiting().length === 3, "No request");
    const [oldest, second] = waiting();
    const talk = $("#queue")!.getAttribute("aria-label");
    pane.scrollTop = 30;
    await sleep(200);
    const top = pane.scrollTop;
    const back = async () => {
      $('[aria-controls="listAsk"]')!.click();
      await until(() => $("#queue")?.getAttribute("aria-label") === talk, "Lost the conversation");
      pane = $("#detailBody")!;
      await sleep(300);
      const end = pane.scrollHeight - pane.clientHeight;
      expect(pane.scrollTop === top, `Position ${pane.scrollTop} of ${end}, not ${top}`);
    };
    if (stage === "notification") {
      write("What counts as paid?");
      $(".cell:nth-child(2) button")!.click();
      await until(() => $(".bar .conn-chip")?.textContent?.includes("Analytics"), "No switch");
      $('[aria-controls="listAsk"]')!.click();
      await until(() => $(".ask-home"), "No other Ask");
      leave();
      await until(opened, "Queue did not open on the other connection");
      expect(opened() !== oldest && waiting().length === 1, "Opened another connection's request");
      desktop(`queue ${second}`);
      await until(() => opened() === second, "Another request opened");
      await held();
      await back();
      expect(field().value === "What counts as paid?", "Lost the draft");
      desktop(`queue ${second}`);
      await until(() => opened() === second, "The request did not open again");
      await back();
      desktop("queue req_settled");
      await stays("the request of the notification no longer waits");
      desktop(`queue ${second}`);
      await until(() => opened() === second, "The request did not open a third time");
    } else if (stage === "order") {
      $(".app-settings")!.click();
      await until(() => $(".first-tab select"), "No setting");
      const select = $<HTMLSelectElement>(".first-tab select")!;
      select.value = "Ask";
      select.dispatchEvent(new Event("change"));
      const first = () => $(".pane-tab")!.getAttribute("aria-controls");
      await until(() => first() === "listAsk", "The tabs kept their order");
      $(".servicebox .close")!.click();
      await sleep(200);
      expect(inAsk() && $("#queue")!.getAttribute("aria-label") === talk, "Lost the conversation");
      expect(pane.scrollTop === top, "Lost the position");
    } else {
      let reads = 0;
      const { core } = window.__TAURI__;
      const { invoke } = core;
      if (stage === "hidden") {
        core.invoke = (command, body) => {
          const { action, hidden } = body as { action: string; hidden?: boolean };
          if (action === "accesses") {
            reads++;
            expect(hidden, "A hidden read passes for a person's");
          }
          return invoke(command, body);
        };
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      }
      if (stage === "stays") {
        leave(59_000);
        await stays("before the minute");
        move();
        ahead = 61_000;
        later(() => {});
        await stays("the mouse moved at 59 seconds");
        write("What counts as paid?");
        leave();
        await stays("a draft");
        write("");
        getSelection()!.selectAllChildren($(".messages .answer p")!);
        leave();
        await stays("a selected text");
        getSelection()!.removeAllRanges();
        $<HTMLButtonElement>(".chat-row .row-menu")!.click();
        leave();
        await stays("an open dialog");
        $<HTMLDialogElement>("dialog.conversation-menu")!.close();
      }
      if (stage === "prepared") {
        let running = true;
        const by = () => (running ? { preparing: "codex-cli" } : {});
        core.invoke = async (command, body) => {
          const { action, input } = body as { action: string; input?: Record<string, string> };
          if (action === "permissions" && input?.kind === "suggest") return by();
          const reply = await invoke(command, body);
          return action === "ask" && input?.action === "list"
            ? { ...(reply as object), ...by() }
            : reply;
        };
        $("[data-new]")!.click();
        await until(() => $(".questions [role=status]"), "No preparation");
        leave();
        await stays("questions being prepared");
        // It ends while the person is in another app.
        document.hasFocus = () => false;
        running = false;
      }
      if (stage === "reply") {
        leave();
        await stays("a reply being written");
        $("[data-stopreply]")!.click();
        await sleep(50);
      }
      leave();
      for (let i = 0; stage === "hidden" && i < 20; i++) later(() => {}, i * 10, "ask");
      await until(() => !inAsk(), "Queue did not open");
      expect(opened() === oldest, "Another request opened");
      if (stage === "hidden") {
        expect(reads === 1, `${reads} hidden reads`);
        core.invoke = invoke;
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      }
      await held();
      if (stage === "next") {
        await back();
        leave();
        await stays("the same request a second time");
        const reject = { action: "review", decision: "reject", reference: "ref-1" };
        await window.__TAURI__.core.invoke("shell", reject);
        leave();
        await until(() => opened() === second, "The next request had no turn");
        await held();
      }
      pane = $("#detailBody")!;
      pane.scrollTop = 0;
    }
  }
  pane.dataset.away = "";
}

// The names go to the agent in the field, only with Schema access.
export async function recipient() {
  const { core } = window.__TAURI__;
  const { invoke } = core;
  const asked: string[] = [];
  let looking = true;
  core.invoke = async (command, body) => {
    const { action, input } = body as { action: string; input?: Record<string, string> };
    if (looking && action === "ask" && input?.action === "list") {
      looking = false;
      later(() => {});
      return { agents: {}, conversations: [], more: false };
    }
    if (action === "permissions" && input?.kind === "suggest") asked.push(input.agent!);
    return invoke(command, body);
  };
  const tab = () => $('[aria-controls="listAsk"]');
  await until(tab, "No tab");
  tab()!.click();
  await until(() => $("button.choose-agent"), "No choice of agent");
  await until(() => asked.length, "No preparation on first visit");
  expect(asked.length === 1 && asked[0] === "codex-cli", `The names went to ${asked}`);
  // Codex, the default, is accepted by name on the next connection. This one was used with Claude.
  // Neither decides for the other.
  const [here] = (await invoke("shell", { action: "profiles" })) as { profileId: string }[];
  await invoke("shell", {
    action: "ask",
    input: {
      action: "send",
      conversationId: crypto.randomUUID(),
      profileId: here!.profileId,
      agent: "claude",
      text: "Which orders?",
      share: true,
    },
  });
  const visit = async (nth: number, name: string) => {
    $(`.cell:nth-child(${nth}) button`)!.click();
    await until(() => $(".bar .conn-chip")?.textContent?.includes(name), "No switch");
    asked.length = 0;
    tab()!.click();
    await until(() => $("button.choose-agent"), "No choice of agent");
  };
  const only = async (id: string) => {
    await until(() => asked.length, `${id} prepares nothing`);
    await sleep(300);
    expect(
      asked.every((agent) => agent === id),
      `The names went to ${asked}, not to ${id}`,
    );
  };
  await visit(2, "Analytics");
  await until(() => $("[data-schema]"), "No Enable");
  $("[data-schema]")!.click();
  await until(() => $("dialog.confirm-change [value=yes]"), "No confirmation");
  expect($("dialog.confirm-change")!.textContent!.includes("Codex will use"), "Another name");
  expect(!asked.length, `The names went to ${asked} before Enable`);
  $("dialog.confirm-change [value=yes]")!.click();
  await only("codex-cli");
  await visit(1, "Billing");
  later(() => {});
  await only("claude");
  // The menu wins over both, on the next connection too.
  for (const [id, name] of [
    ["codex-cli", "Codex"],
    ["claude", "Claude"],
  ] as const) {
    asked.length = 0;
    $("button.choose-agent")!.click();
    const choice = () => $(`dialog[open] [data-choice="${id}"]`);
    await until(choice, "No menu");
    choice()!.click();
    await until(
      () => $(".questions [role=status]")?.textContent?.startsWith(name),
      `${name} prepares nothing`,
    );
    expect(asked.length && asked.every((agent) => agent === id), `The names went to ${asked}`);
  }
  await visit(2, "Analytics");
  await only("claude");
  $("#detailBody")!.dataset.away = "";
}
