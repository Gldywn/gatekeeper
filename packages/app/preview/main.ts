// The fixture host first: the window asks it for its version and profiles as it loads.
import { chat, desktop, invalidCommandReply, later } from "./host";
import "../src/main";
import clouds from "../../service/src/cloud-models.json";
import { askAgents } from "../src/agents";
import { scenario } from "./fixtures";

function visibleWord(pane: HTMLElement, paragraph: Element, word: string) {
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.textContent!.indexOf(word);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + word.length);
    const line = range.getBoundingClientRect();
    const box = pane.getBoundingClientRect();
    return line.top >= box.top && line.bottom <= box.bottom;
  }
  return false;
}

// Plays one rule of who moves a conversation, and fails with what the person would have seen.
async function play(name: string) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector);
  const pane = $("#detailBody")!;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const expect = (ok: unknown, what: string) => {
    if (ok) return;
    document.title = what;
    throw Error(what);
  };
  async function until(ready: () => unknown, what: string) {
    for (let i = 0; i < 80 && !ready(); i++) await sleep(50);
    expect(ready(), what);
  }
  const approve = () => $<HTMLButtonElement>(".turn:last-child [data-approve]");
  const card = () => $(".turn:last-child .review-slot")!;
  const host = () => $(".turn:last-child [data-request]")!;
  const top = (e: Element) => e.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  const whole = (e: Element) => top(e) >= -1 && top(e) + e.clientHeight <= pane.clientHeight + 1;
  const agent = (text: string) => later(() => chat.write(text), 0, "ask");
  const bottom = () => pane.scrollHeight - pane.clientHeight;
  // Reads the whole statement, as the person has to.
  async function read() {
    await until(approve, "No request");
    pane.scrollTop += top(card()) + card().clientHeight - pane.clientHeight + 1;
    await until(() => !approve()!.disabled, "Approve stayed grey after the end was shown");
  }
  // How far the foot of the card went from where it was, in the last watched frames.
  let drift = 0;
  async function watched(act: () => Promise<unknown>) {
    const states: string[] = [];
    let live = true;
    const foot = () => card().getBoundingClientRect().bottom;
    const start = foot();
    drift = 0;
    const look = () => {
      const button = approve();
      const state = !button ? "gone" : button.disabled ? "grey" : "ready";
      if (states.at(-1) !== state) states.push(state);
      drift = Math.max(drift, Math.abs(foot() - start));
      if (live) requestAnimationFrame(look);
    };
    look();
    await act();
    await sleep(100);
    live = false;
    return states.join(" ");
  }
  if (name === "enlarge" || name === "rows") {
    await until(() => $(".turn:last-child .tabulator-row"), "No result rows");
    await sleep(400);
    const slot = $(".turn:last-child .grid-slot")!;
    if (name === "rows") {
      const sql = $(".turn:last-child .sql-toggle")!;
      const rows = slot.querySelector<HTMLElement>(".tabulator-row")!;
      const height = slot.offsetHeight;
      for (let i = 0; i < 2; i++) {
        sql.click();
        await sleep(700);
        expect(rows.offsetHeight && slot.offsetHeight === height, "SQL changed the result grid");
      }
    } else {
      const before = top(slot);
      const zoom = slot.querySelector<HTMLButtonElement>(".res-zoom")!;
      zoom.click();
      await sleep(300);
      expect(Math.abs(top(slot) - before) <= 1, "Enlarge moved the result");
      const rows = slot.querySelector<HTMLElement>(".tabulator-tableholder")!;
      rows.scrollTop = rows.scrollHeight;
      await sleep(200);
      expect(rows.scrollTop > 0, "Large result did not scroll");
      slot.querySelector<HTMLButtonElement>("[data-results-close]")!.click();
      await sleep(400);
      expect(document.activeElement === zoom, "Focus did not return to Enlarge");
      expect(Math.abs(top(slot) - before) <= 1, "Closing the enlarged table moved the result");
      expect(rows.scrollTop === 0, `Preview scrolled to ${rows.scrollTop}`);
    }
    pane.dataset.placed = "";
    return;
  }
  await until(approve, "No request");
  await sleep(400);
  if (name === "steady") {
    pane.scrollTop = bottom();
    await read();
    const scrolled = await watched(async () => {
      for (let i = 0; i < 12; i++) {
        pane.scrollTop += i % 2 ? 24 : -24;
        // A look of the window can come before the scroll event.
        later(() => {});
        await sleep(40);
      }
    });
    expect(scrolled === "ready", `Approve while scrolling: ${scrolled}`);

    const written = await watched(async () => {
      for (let i = 0; i < 6; i++) {
        agent("I will compare this with last month once it has run.\n");
        await sleep(90);
      }
    });
    expect(host().nextElementSibling, "The agent wrote nothing");
    expect(written === "ready", `Approve while the agent writes: ${written}`);
    expect(drift <= 1, `The writing moved the card by ${drift} px`);

    const hits = [{ schema: "public", table: "orders", property: "client_data" as const }];
    const checked = await watched(async () => {
      later(() => Object.assign(chat.waiting()!, { facts: [] }));
      await sleep(150);
      const row = chat.waiting()!;
      later(() => (row.permissions = { unresolved: false, refreshing: true, hits: [] }));
      await sleep(150);
      later(() => (row.permissions = { unresolved: false, hits: [] }));
      await sleep(150);
    });
    expect(checked === "ready", `Approve after a check that found nothing: ${checked}`);
    expect(drift <= 1, `The check moved the card by ${drift} px`);

    const adjust = () => $(".turn:last-child .cs-legend .correct");
    const columns = [{ schema: "public", table: "orders", column: "status" }];
    later(() => (chat.waiting()!.permissions = { unresolved: false, hits: [], columns }));
    await sleep(200);
    expect(!adjust() && !$(".turn:last-child .cs-legend")!.textContent, "Columns with no column");
    // Something new to read is a change. It takes the button back once.
    const warned = await watched(async () => {
      later(() => (chat.waiting()!.permissions = { unresolved: false, hits, columns }));
      await sleep(2000);
    });
    expect(adjust(), "Nothing to correct the mark with");
    expect(warned === "ready grey ready", `Approve after a warning: ${warned}`);
    expect(drift <= 1, `The warning moved the card by ${drift} px`);
  } else if (name === "returned") {
    await read();
    // Auto mode starts the read, then gives it back without a word. Stop was under the pointer.
    const run = await watched(async () => {
      later(() => Object.assign(chat.waiting()!, { startedAt: Date.now(), automatic: true }));
      await sleep(400);
      later(() => Object.assign(chat.waiting()!, { startedAt: undefined, automatic: undefined }));
      await sleep(1500);
    });
    expect(run === "ready gone grey ready", `Approve around a run: ${run}`);
    // A check that ends in the middle of a wait does not start another.
    later(() => (chat.waiting()!.hold = { kind: "relation", name: "orders" }));
    await until(() => approve()!.disabled, "A hold did not make Approve wait");
    const since = performance.now();
    await sleep(500);
    later(() => Object.assign(chat.waiting()!, { facts: [] }));
    await until(() => !approve()!.disabled, "Approve stayed grey");
    const waited = performance.now() - since;
    expect(waited < 1150, `Approve waited ${Math.round(waited)} ms`);
  } else if (name === "reopen") {
    // Another statement arrives out of view, then only its first lines are read.
    pane.scrollTop = 0;
    await sleep(100);
    later(() => {
      const row = chat.waiting()!;
      row.reference += "+";
      row.sql = "SELECT 1";
    });
    // Text below the request, for its place to be the same on the way back.
    for (let i = 0; i < 60; i++) agent("I will compare this with last month once it has run.\n");
    await until(() => bottom() > 1200, "The agent wrote nothing");
    pane.scrollTop += top(card()) - pane.clientHeight + 170;
    // The results above come late, and the whole request fits in the pane until then.
    const { core } = window.__TAURI__;
    const { invoke } = core;
    core.invoke = async (command, body) => {
      const { input } = body as { input?: { action: string } };
      if (input?.action === "requests") await sleep(400);
      return invoke(command, body);
    };
    await sleep(1200);
    expect(approve()!.disabled, "The end is already in view");
    $('[aria-controls="listQueue"]')!.click();
    await sleep(200);
    $('[aria-controls="listAsk"]')!.click();
    await until(() => $(".grid-slot .tabulator") && approve(), "No conversation");
    await sleep(1500);
    const end = $(".turn:last-child .sql-body")!.getBoundingClientRect().bottom;
    const bar = $(".turn:last-child .dbar")!.getBoundingClientRect().top;
    expect(end > bar, "The end of the statement is in view");
    expect(approve()!.disabled, "Approve came back without the end of the statement");
    await read();
  } else if (name === "guard" || name === "foldGuard") {
    await read();
    const fold = () => card().querySelector<HTMLButtonElement>(".sql-toggle")!.click();
    if (name === "foldGuard") {
      fold();
      const old = card().querySelector(".sql");
      later(() => (chat.waiting()!.facts = []));
      await until(() => !old?.isConnected, "No redraw");
      expect(card().querySelector(".sql[hidden]"), "The same statement reopened");
      fold();
      await read();
    }
    // From its first line, the request comes back with another statement, taller than the pane.
    pane.scrollTop += top(card());
    await sleep(100);
    const before = card().querySelector(".sql")!;
    const columns = Array.from({ length: 40 }, (_, i) => `count(*) AS copy_${i}`);
    later(() => {
      const row = chat.waiting()!;
      row.reference += "+";
      row.sql = row.sql.replace("count(*) AS orders", `${columns}, count(*) AS orders`);
    });
    await until(() => !before.isConnected && approve()?.disabled, "Another statement kept Approve");
    if (name === "foldGuard") {
      expect(card().querySelector(".sql:not([hidden])"), "A new statement stayed folded");
      fold();
      await sleep(1100);
      expect(approve()!.disabled, "Folding unlocked Approve");
      expect(!card().querySelector(".nb-msg")?.checkVisibility(), "Scroll cue without SQL");
      fold();
    }
    pane.scrollTop += top(card());
    await sleep(1200);
    expect(approve()!.disabled, "Approve came before the end of the statement");
    expect($(".turn:last-child .nb-msg")?.checkVisibility(), "No reason beside Approve");
    const { bottom: foot } = approve()!.getBoundingClientRect();
    expect(foot <= pane.getBoundingClientRect().bottom, "Approve is out of reach");
    const bar = card().querySelector(".dbar")!;
    expect(top(bar) + bar.clientHeight >= pane.clientHeight - 1, "SQL below the decision bar");
    await read();
    pane.scrollTop += top(card());
    await sleep(300);
    expect(!approve()!.disabled, "Reading it again took Approve back");
  } else if (name === "jump") {
    await read();
    pane.scrollTop = 0;
    await sleep(150);
    agent("I can compare the counts once the query runs.");
    await until(() => $("[data-newtext]:not([hidden])"), "No new text");
    $("[data-newtext]")!.click();
    expect(bottom() - pane.scrollTop < 1, "The jump glided past a request");
    expect(approve()!.disabled, "The jump brought a live Approve");
    await read();
  } else if (name === "end" || name === "middle") {
    pane.scrollTop = bottom();
    await read();
    if (name === "middle") {
      for (let i = 0; i < 90; i++) agent("I will compare this with last month once it has run.\n");
      await until(() => bottom() - pane.scrollTop > 900, "The request is at the end");
      pane.scrollTop += top(card()) - 40;
      await sleep(200);
    }
    const before = top(host());
    const decide = scenario.stage === "refusal" ? "[data-reject]" : "[data-approve]";
    const button = $(`.turn:last-child ${decide}`)!;
    button.focus({ preventScroll: true });
    button.click();
    let away = 0;
    let live = true;
    const look = () => {
      away = Math.max(away, Math.abs(top(host()) - before));
      if (live) requestAnimationFrame(look);
    };
    look();
    await until(() => host().matches(".query-receipt"), "No result");
    await sleep(500);
    live = false;
    expect(whole(host()), `The result is at ${top(host())} of ${pane.clientHeight}`);
    // A card taller than the pane has its first line above it, and its result comes back into view.
    expect(
      before < 0 || away <= 1,
      `The request moved by ${Math.round(away)} px, from ${before} to ${top(host())}`,
    );
    if (scenario.stage === "longReply") {
      const start = "Most orders have shipped.";
      agent(start);
      await until(() => host().nextElementSibling?.textContent === start, "No short reply");
      const jump = () => $("[data-newtext]:not([hidden])");
      expect(!jump() && !$("[data-reading-start]"), "Marked a reply in view");
      const held = top(host());
      agent(Array.from({ length: 18 }, (_, i) => `\nOrder ${1842 + i} is waiting.`).join(""));
      await until(jump, "No jump for the long reply");
      const paragraph = host().nextElementSibling!;
      expect(!paragraph.children.length, "Split a continuing reply");
      expect(Math.abs(top(host()) - held) <= 1, "The reply moved the result");
      jump()!.click();
      await sleep(100);
      agent("\nI can list the others.");
      await sleep(1100);
      expect(visibleWord(pane, paragraph, "Order 1842"), "Missed the first new order");
      const away = bottom() - pane.scrollTop > 1;
      expect(!!jump() === away, "Lost the new text or stopped following");
    }
  } else if (name === "fold") {
    const button = $(".turn:nth-child(3) .sql-toggle")!;
    pane.scrollTop += top(button) - pane.clientHeight + 40;
    await sleep(200);
    const before = top(button);
    button.click();
    await sleep(700);
    const sql = $(".turn:nth-child(3) .proof .sql")!;
    expect(top(sql) >= 0, `The statement starts at ${top(sql)}`);
    expect(whole(sql), `The statement ends at ${top(sql) + sql.clientHeight}`);
    button.click();
    await sleep(700);
    expect(Math.abs(top(button) - before) <= 1, `Folding left the button at ${top(button)}`);
  } else if (name === "back") {
    pane.scrollTop = 150;
    await sleep(200);
    const mark = $(".turn:nth-child(2)")!;
    const before = top(mark);
    $('[aria-controls="listQueue"]')!.click();
    await sleep(300);
    $('[aria-controls="listAsk"]')!.click();
    await until(() => $(".turn:nth-child(2) .grid-slot .tabulator"), "No conversation");
    await sleep(400);
    expect(Math.abs(top($(".turn:nth-child(2)")!) - before) <= 1, "Coming back moved the place");
  }
  document.title = "played";
  pane.dataset.placed = "";
}

const { view } = scenario;
if (view) {
  const show = async () => {
    async function find<T extends HTMLElement = HTMLButtonElement>(selector: string) {
      for (let i = 0; i < 600; i++) {
        const button = document.querySelector<T>(selector);
        if (button && !button.matches(":disabled") && !button.closest("[inert]")) return button;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw Error("Missing fixture control");
    }
    async function click(selector: string) {
      const button = await find(selector);
      // Selecting the first request must not scroll an embedding page to the frame.
      const embedded = document.body.hasAttribute("data-fixtures");
      if (embedded) document.body.inert = true;
      button.click();
      if (embedded) document.body.inert = false;
    }
    async function choose(tls: string) {
      const mode = await find<HTMLSelectElement>(".profile select");
      if (mode.value === tls) return;
      mode.value = tls;
      mode.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (view === "order") {
      if (!scenario.stage) return;
      const escaping = scenario.stage === "escape";
      if (escaping) await click(".ix-row.pend");
      const source = await find(".cell:nth-child(3) .select");
      if (escaping || scenario.stage === "keyboard") {
        source.focus();
        source.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            key: escaping ? "Escape" : "ArrowUp",
            shiftKey: !escaping,
          }),
        );
        return;
      }
      const { left, top, height } = source.getBoundingClientRect();
      const pointer = (type: string, y: number) =>
        source.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            clientX: left + 30,
            clientY: y,
          }),
        );
      pointer("pointerdown", top + height / 2);
      pointer("pointermove", top - height * 0.75);
      if (scenario.stage === "drop") pointer("pointerup", top - height * 0.75);
    } else if (view === "ask") {
      document.hasFocus = () => true;
      if (scenario.away === "recipient") return (await import("./absence")).recipient();
      if (scenario.first !== "ask") await click('[aria-controls="listAsk"]');
      if (scenario.ask === "list" || scenario.ask === "new") {
        await find("#listAsk .new-q");
        await click(".pane-back");
      } else if (
        scenario.ask &&
        !["none", "start", "ready", "auto", "looking", "generating"].includes(scenario.ask)
      ) {
        const row = await find(
          scenario.ask === "old" ? ".chat-row:last-child [data-open]" : ".chat-row [data-open]",
        );
        if (scenario.stage === "measure") {
          const heap = () =>
            (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
              ?.usedJSHeapSize;
          const before = heap();
          const start = performance.now();
          const observer = new MutationObserver(() => {
            const last = document.querySelector(
              scenario.ask === "manyResults"
                ? ".turn:nth-child(30) .grid-slot .tabulator"
                : ".turn:nth-child(100) .answer",
            );
            if (!last?.getBoundingClientRect().height) return;
            observer.disconnect();
            const ms = performance.now() - start;
            // Some browsers reuse the previous heap sample within a frame.
            setTimeout(() => {
              document.title = JSON.stringify({ ms, before, after: heap() });
            }, 200);
          });
          observer.observe(document.querySelector("#queue")!, { subtree: true, childList: true });
        }
        row.click();
        if (scenario.ask === "updates") {
          const pane = await find<HTMLElement>("#detailBody");
          await find(".turn:nth-child(2) .grid-slot .tabulator");
          const stage = scenario.stage;
          const formatted = stage === "format";
          const closing = stage === "closing";
          const long = stage === "long";
          const inline = formatted || stage === "inline";
          const streaming = inline || closing || long || stage === "append";
          const write = (value: string) => later(() => chat.write(value), 0, "ask");
          const last = ".turn:last-child .answer p";
          if (streaming) {
            const start = formatted
              ? "`North` has **t"
              : closing
                ? "**North"
                : inline
                  ? "North has"
                  : "North has two orders.\nWest has one.";
            write(start);
            await find(`${last}:not(:empty)`);
            if (pane.querySelector("[data-reading-start]")) throw Error("Marked a reply in view");
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
          pane.scrollTop -= 90;
          await new Promise((resolve) => pane.addEventListener("scroll", resolve, { once: true }));
          const before = pane.scrollTop;
          const button = "[data-newtext]:not([hidden])";
          if (closing) {
            write("*");
            await find(button);
            write("*");
            await find(`${last} strong`);
            if (document.querySelector(button)) throw Error("Marked a vanished delimiter");
          }
          if (long) {
            write(`\n\nStart with **order 1842**.\n${"The next order can wait.\n".repeat(55)}`);
          } else if (streaming) {
            write(formatted ? "wo" : inline ? " two orders." : "\n\nStart with order 1842.");
          } else later(() => chat.answer(), 0, "ask");
          await find(button);
          const p = await find(last);
          if (formatted) {
            const name = p.querySelector("code")!;
            const selection = getSelection()!;
            const prefix = p.lastChild as Text;
            selection.setBaseAndExtent(prefix, prefix.length, prefix, prefix.length - 3);
            write("** orders.");
            await find(`${last} strong`);
            if (
              !name.isConnected ||
              p.textContent !== "North has two orders." ||
              selection.toString() !== "two"
            )
              throw Error("Formatting changed the selection or reading position");
            selection.removeAllRanges();
          }
          if (Math.abs(before - pane.scrollTop) > 1) throw Error("New text moved the reader");
          if (stage === "jump" || streaming) {
            await click("[data-newtext]");
            await new Promise((resolve) => setTimeout(resolve, 1100));
            if (streaming && p.matches("[data-reading-start]"))
              throw Error("Separated a continuing paragraph");
            if (!visibleWord(pane, p, inline ? "two" : "1842"))
              throw Error("Missed the first new word");
            const room = pane.scrollHeight - pane.clientHeight - pane.scrollTop;
            if (long) {
              if (room < pane.clientHeight) throw Error("Skipped to the last screen");
              const held = pane.scrollTop;
              write("One more order.");
              await find(button);
              if (Math.abs(held - pane.scrollTop) > 1) throw Error("Lost the first new word");
            } else if (room > 1) throw Error("The new reply is out of view");
          }
          pane.dataset.reading = "";
        }
        if (scenario.play) return play(scenario.play);
        if (scenario.away) return (await import("./absence")).play(scenario.away);
        if (scenario.ask === "reveal") {
          const sql = await find(".turn:nth-child(2) .card .sql");
          const pane = await find<HTMLElement>("#detailBody");
          // The end is below the pane, and the other card that shrinks does not bring it up.
          pane.scrollTop +=
            sql.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom - 50;
          await click(".turn:first-child [data-reject]");
          await find(".turn:first-child .query-receipt");
          await new Promise((resolve) => setTimeout(resolve, 1200));
          if (document.querySelector(".turn:nth-child(2) [data-approve]:enabled"))
            throw Error("Approve came before the end of the statement");
          pane.scrollTop = pane.scrollHeight;
          await find(".turn:nth-child(2) [data-approve]");
        }
        if (
          scenario.stage === "settle" ||
          scenario.stage === "clamp" ||
          scenario.stage === "finish"
        ) {
          const sql = await find<HTMLElement>(".turn:nth-child(2) .card .sql");
          const section = sql.closest<HTMLElement>(".review-slot")!;
          section.scrollIntoView({ block: "end" });
          const button = await find(".turn:nth-child(2) [data-approve]");
          const pane = await find<HTMLElement>("#detailBody");
          pane.scrollTop =
            scenario.stage === "finish"
              ? pane.scrollHeight
              : scenario.stage === "clamp"
                ? pane.scrollHeight - pane.clientHeight - 80
                : 0;
          const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          await frame();
          const top = button.getBoundingClientRect().top;
          if (button.disabled) throw Error("Scrolling held Approve");
          if (scenario.stage === "settle") {
            // Make the same scroll event see both the receipt and a manual scroll.
            const changes = new MutationObserver(() => {
              if (!pane.querySelector(".query-receipt")) return;
              changes.disconnect();
              pane.scrollTop += 8;
            });
            changes.observe(pane, { subtree: true, childList: true });
          }
          if (scenario.stage === "finish") await find(".live-bar[hidden]");
          else {
            await click(".turn:first-child [data-reject]");
            await find(".turn:first-child .query-receipt");
          }
          await frame();
          const moved = button.getBoundingClientRect().top !== top;
          if (scenario.stage === "finish") {
            if (moved || button.disabled) throw Error("The end of the reply moved or held Approve");
          } else if (!moved || !button.disabled) throw Error("Missing hold on the next request");
          await find(".turn:nth-child(2) [data-approve]");
          button.scrollIntoView({ block: "center" });
          pane.dataset.settled = "";
        }
        if (scenario.stage === "menu") await click(".pane-back");
        if (scenario.ask === "resume" || scenario.ask === "stream") {
          const pane = await find<HTMLElement>("#detailBody");
          const field = await find<HTMLTextAreaElement>(".compose textarea");
          await find(".turn:nth-child(50)");
          const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          await frame();
          field.value = "A draft\nwith two lines";
          field.dispatchEvent(new Event("input"));
          await frame();
          if (pane.scrollHeight - pane.scrollTop - pane.clientHeight > 4)
            throw Error("The composer hid the last line");
          pane.scrollTop = 500;
          await frame();
          if (scenario.ask === "resume") {
            await click(".chat-row:last-child [data-open]");
            await find(".grid-slot");
            await click(".chat-row [data-open]");
            await find(".turn:nth-child(50)");
          } else await find("[data-newtext]:not([hidden])");
          await frame();
          if (pane.scrollTop === 500 && field.value === "A draft\nwith two lines")
            pane.dataset.resumed = "";
        }
        if (scenario.ask === "stopped") await click("[data-edit]");
      }
      if (scenario.stage === "status" || scenario.ask === "busy" || scenario.ask === "arrival") {
        const field = await find<HTMLTextAreaElement>(".compose textarea");
        field.value = "What counts as paid?";
        field.dispatchEvent(new Event("input"));
        if (scenario.stage === "status") {
          // A capture can't send. Render the same refusal as a foreground Send.
          const { busy, statusLine } = await import("../src/thread");
          const button = await find(".ask-home, .turn:last-child [data-ask-retry]");
          const agent = scenario.agent?.startsWith("claude") ? "claude" : "codex-cli";
          statusLine(button.closest(".turn") ?? button, busy(askAgents[agent]), "draft");
        }
      }
    } else if (view === "create-tag") {
      await click(".cell .plain");
      await click(".ct-trigger");
      const input = await find<HTMLInputElement>(".ct-search input");
      input.value = "production";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (view === "url") {
      await click("main .btn");
      (await find<HTMLInputElement>(".profile [name=url]")).value =
        "postgres://analyst@db.example.com/books";
      await click(".profile .import");
    } else if (view === "add" || view === "import") {
      if (scenario.profiles) await click(".add button");
      if (view === "import") await click(".import-offers button");
    } else if (view === "model") {
      // The offscreen fixture stands in for a foreground window during the save.
      document.hasFocus = () => true;
      await click(".tabs .models");
      if (!scenario.model) return;
      const model = scenario.model === "jev" ? clouds.jev : clouds.gemini;
      await click(`[data-open="${model.id}"]`);
      if (!scenario.stage || scenario.stage === "saved") return;
      const field = await find("#model-key");
      field.value = crypto.randomUUID();
      field.dispatchEvent(new Event("input"));
      if (scenario.stage !== "pasted") await click(".model .test");
      if (scenario.stage === "replace") await click(".model .replace");
      if (scenario.stage === "use") await click(".model .use");
      if (scenario.stage === "cutoffs") {
        await click(".model .edit");
        const score = await find(".cutoffs input");
        score.value = "25";
        score.dispatchEvent(new Event("input"));
      }
    } else if (view === "quit") {
      await click(".more-data");
      desktop("quit");
    } else if (view === "checkUpdate") {
      await click(".bar .gear");
      desktop("checkUpdate");
    } else if (view === "commands") {
      await click(".cell .plain");
      const fourth = await find(".command:nth-child(4) .choice");
      await document.fonts.ready;
      await new Promise((resolve) => setTimeout(resolve, 300));
      fourth.focus();
      fourth.scrollIntoView({ block: "start" });
    } else if (view === "test") {
      const { invalid, trust } = scenario;
      const editing = (invalid || trust) && scenario.profiles && !scenario.add;
      if (scenario.add && scenario.profiles) await click(".add button");
      await click(editing ? ".cell .plain" : "main .btn");
      const fields: Record<string, string> = editing
        ? {}
        : {
            name: "Books",
            host:
              (trust && !trust.startsWith("name")) || scenario.remote || invalid
                ? "db.example.com"
                : "localhost",
            user: "analyst",
            database: "books",
            password:
              trust === "blank" || trust === "name-blank"
                ? ""
                : crypto.randomUUID().slice(0, scenario.weak ? 6 : 10),
          };
      if (scenario.changeUser)
        Object.assign(fields, {
          name: "Atelier",
          host: "db.example.com",
          port: "6543",
          database: "atelier",
          user: "lino.atelier",
        });
      if (trust === "name-default") {
        fields.serverName = "";
        fields.password = crypto.randomUUID().slice(0, 10);
      }
      if (invalid === "url") {
        document.querySelector<HTMLInputElement>(".profile [name=url]")!.value =
          "postgres://analyst@db.example.com";
        return click(".profile .import");
      }
      if (invalid === "host") fields.host = "db.example.com:5432";
      if (invalid === "serverName") fields.serverName = "*.example.com";
      if (invalid === "database") fields.database = "billing\teu";
      if (invalid === "user") fields.user = "books\treader";
      if (invalid === "name") fields.name = "Billing\tEU";
      if (invalid === "password") fields.password = crypto.randomUUID().repeat(456);
      if (invalid === "ca" || trust === "file" || trust === "name-file") {
        const input = document.querySelector<HTMLInputElement>(".profile [type=file]")!;
        const files = new DataTransfer();
        files.items.add(new File([], "example.pem"));
        input.files = files.files;
        input.dispatchEvent(new Event("change"));
        if (scenario.tlsOff) await choose("disable");
      }
      for (const [name, value] of Object.entries(fields)) {
        const input = document.querySelector<HTMLInputElement>(`.profile [name="${name}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (trust === "file") return;
      if (!scenario.commands) await click(editing && !trust ? ".profile .btn" : ".profile .test");
      else if (invalid) {
        const action = editing ? "save" : "test";
        await find(`[data-control="${action}"]:enabled`);
        invalidCommandReply(action);
      }
      if (trust === "names-selected") {
        const picker = await find<HTMLSelectElement>(".names select");
        picker.selectedIndex = 3;
        picker.dispatchEvent(new Event("input", { bubbles: true }));
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      }
    } else if (view === "audit" || view === "export") {
      await click('[aria-controls="listAudit"]');
      if (view === "export") {
        await click("[data-export-open]:not([hidden])");
        if (scenario.audit === "error") await click(".audit-export .btn:enabled");
      }
    } else if (view === "disable" || view === "restart" || view === "retry") {
      await click(view === "disable" ? ".servicebox .danger" : ".servicebox .control");
      if (view !== "retry") await click("dialog [value=yes]");
    } else if (view.startsWith("recent")) await click(".ix-row.done, .ix-row:not(.pend)");
    else if (view === "settings") await click(".bar .gear");
    else if (view === "first") {
      await click(".app-settings");
      const select = await find<HTMLSelectElement>(".first-tab select");
      select.value = "Ask";
      select.dispatchEvent(new Event("change"));
      await find(".first-tab [role=alert]");
      const [tab] = document.querySelectorAll(".pane-tab");
      const saved = document.querySelector<HTMLSelectElement>(".first-tab select")!.value;
      if (saved !== "Queue" || tab.getAttribute("aria-controls") !== "listQueue")
        throw Error("A failed save changed the tabs");
      document.querySelector<HTMLElement>(".first-tab")!.dataset.kept = "";
    } else {
      await click(".ix-row.pend");
      if (view === "confirm") await click("[data-approve]");
      if (view === "menu") await click(".bar [data-mode-trigger]");
      if (view === "help") await click(".bar .help-auto");
      if (view === "status") await click(".bar .inspect");
    }
  };
  void show();
}
