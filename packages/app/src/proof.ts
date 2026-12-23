import { loadPgParser, readPg } from "../../sql/src/pg/parse";
import { wasmBytes } from "../../sql/src/pg/wasm";
import { checkIcon } from "../../ui/src/icons";
import { mountResultGrid } from "../../ui/src/render/grid";
import { revealTogether } from "./readiness";

// The title bar can add one point to the content height, as in capture02.
function defaultHeight() {
  return innerHeight === 800 || innerHeight === 801;
}

const tick = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

export async function captureLoader(region = document.body) {
  if (innerWidth !== 1200 || !defaultHeight()) return;
  while (!region.querySelector(".loading-cover")) await tick();
  const cover = region.querySelector<HTMLElement>(".loading-cover")!;
  const launch = region === document.body;
  if (!region.inert || cover.textContent?.trim()) throw Error("loader scope");
  if (
    launch
      ? document.querySelector("header, main")
      : document.body.inert || document.querySelector("aside")!.closest("[inert]")
  )
    throw Error("incomplete reveal");
  const bounds = cover.getBoundingClientRect();
  const scale = cover.querySelector("svg")!.getBoundingClientRect().width / 220;
  if (
    bounds.left !== (launch ? 0 : 77) ||
    bounds.top !== (launch ? 0 : 47) ||
    Math.abs(scale - (launch ? 1 : 0.74)) > 0.001
  )
    throw Error("loader geometry");
  const motion = cover.getAnimations({ subtree: true });
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (motion.length !== (reduced ? 0 : 2)) throw Error("loader motion");
  for (const animation of motion) animation.pause();
  for (let frame = 0; frame < (launch && !reduced ? 128 : 1); ++frame) {
    for (const animation of motion) animation.currentTime = launch ? frame * 50 : 1900;
    await tick();
    await tick();
    await window.__TAURI__.core.invoke(
      "shell",
      launch ? { action: "captureLoader", frame } : { action: "captureContext" },
    );
  }
}

async function proveRead(mode: unknown) {
  const invoke = (action: string, sample?: string) =>
    window.__TAURI__.core.invoke("shell", { action, sample });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const focus = async () => {
    if (mode === "commands") {
      await invoke("captureFocus");
      return;
    }
    for (let i = 0; i < 5 && !document.hasFocus(); i++) {
      await invoke("captureFocus");
      await sleep(300);
    }
    if (!document.hasFocus()) throw Error();
  };
  const resultCell = "[data-result-grid] .tabulator-cell:not(.tabulator-row-header)";
  let lastSelector = "";
  let clickedRow = "";
  const wait = async (selector: string, limit = 12000) => {
    lastSelector = selector;
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      const node = document.querySelector<HTMLElement>(selector);
      if (node) return node;
      await sleep(100);
    }
    throw Error("missing review state");
  };
  const checkAgent = async (selector: string, name: string) => {
    if ((await wait(selector)).textContent !== name) throw Error("access name");
  };
  let check = "read";
  try {
    if (mode === "commands") {
      check = "acceptance";
      const press = async (key: string) => {
        await focus();
        await sleep(220);
        return window.__TAURI__.core.invoke("shell", { action: "captureControl", key });
      };
      const snap = async (name: string, selector: string) => {
        await wait(selector);
        await focus();
        await sleep(400);
        await invoke(`capture${name}`);
      };
      const click = async (selector: string) => (await wait(selector)).click();
      const state = (key: string) => `.opening[data-state="${key}"]`;
      await click(".cell .plain");
      await snap("01", ".before");
      await press("add-0");
      await wait(".command");
      await press("paste");
      await press("keep");
      await press("pair");
      await snap("02", ".command + .command");
      await press("add-0");
      await snap("03", ".command + .command + .command");
      await press("check");
      await press("menu-2");
      await press("up-2");
      await press("menu-1");
      await snap("04", "[data-control=remove]");
      await press("remove-1");
      await press("pair");
      await snap("Removed", ".command");
      await press("test-0");
      await wait(state("command"));
      await click(".stop-setup");
      await press("pair");
      await press("save-0");
      await wait(".cell");
      if ((await press("launches")) !== "1") throw Error();
      await invoke("captureSample", "read");
      await wait(state("command"));
      await wait(".ix-row:not(.pend)");
      if (document.querySelector(".pend")) throw Error();
      await snap("09", state("command"));
      await press("output-0");
      await snap("Shown", ".opening pre:not([hidden])");
      if (document.body.textContent?.includes("Sign-in expired")) throw Error();
      await press("inert");
      await press("unsupported");
      await press("retry-0");
      await snap("Unsupported", state("unsupported"));
      await press("support");
      if ((await press("launches")) !== "2") throw Error();
      await press("sign");
      await invoke("captureSample", "read");
      await snap("06", state("running"));
      await wait(".pend:disabled");
      await invoke("captureSample", "read");
      await wait(".pend:disabled + .pend:disabled");
      if ((await press("launches")) !== "3") throw Error();
      await press("slow");
      await sleep(950);
      await snap("07", state("running"));
      await press("wait");
      await wait(state("waiting"));
      await press("output-0");
      await snap("08", ".opening pre:not([hidden])");
      await press("checkServer");
      await snap("Check", state("checking"));
      await press("pass");
      await snap("Connect", state("connecting"));
      await press("ready");
      await wait('.bar .inspect [data-mark="ok"]');
      if (document.querySelectorAll(".pend").length !== 2) throw Error();
      await snap("Header", ".pend:enabled + .pend:enabled");
      if (document.querySelectorAll(".agent-chip").length !== 1) throw Error();
      const second = await wait(".pend:enabled + .pend:enabled");
      second.click();
      await focus();
      await click("[data-approve]:enabled");
      await wait(`.ix-row:not(.pend)[data-row="${second.dataset.row}"]`);
      await invoke("captureSample", "verify");
      await click(".bar .inspect");
      await click("#details .link-command");
      await press("closed");
      await sleep(900);
      if (document.querySelector('.pend,.opening,.bar .inspect [data-mark="ok"]')) throw Error();
      await press("delayed");
      await invoke("captureSample", "metadata");
      await wait('.bar .inspect [data-mark="ok"]');
      if ((await press("launches")) !== "4" || document.querySelector(".pend")) throw Error();
      await click(".bar .inspect");
      await click("#details .link-command");
      await sleep(900);
      await press("closed");
      await press("ready");
      await click(".cell .plain");
      await wait(".command");
      const tls = (await wait(".profile select")) as HTMLSelectElement;
      tls.value = "verify-full";
      tls.dispatchEvent(new Event("input", { bubbles: true }));
      const password = (await wait('[name="password"]')) as HTMLInputElement;
      const typed = crypto.randomUUID();
      password.value = typed;
      password.dispatchEvent(new Event("input", { bubbles: true }));
      await press("test-0");
      await snap("NoTls", '.failure .retry[data-control="test"]');
      await press("test-1");
      await snap("Tested", ".testresult");
      if (tls.value !== "disable" || password.value !== typed) throw Error();
      await press("closed");
      await click(".profile .cancel");
      await press("sign");
      await invoke("captureSample", "read");
      await wait(state("running"));
      await click(".cell .plain");
      await wait(".command");
      await press("add-0");
      await press("check");
      await press("save-0");
      await sleep(1100);
      await snap("05", ".command + .command + .command");
      await press("save-0");
      await wait(".cell");
      await sleep(900);
      const snapshot = (await invoke("accesses")) as {
        reviews: unknown[];
        agents: { allowed: unknown[] }[];
        routes: unknown[];
      };
      if (
        snapshot.routes.length ||
        snapshot.reviews.length ||
        snapshot.agents.some((a) => a.allowed.length)
      )
        throw Error();
      await press("closed");
      if ((await press("launches")) !== "7") throw Error();
      return await invoke("captureSample", "finish");
    }
    const model = mode === "model";
    const kev = mode === "kev" || mode === "kev-offline";
    if (kev || mode === "life" || mode === "desktop" || mode === "accept" || model) {
      check = "lifecycle";
      const click = async (selector: string) => {
        await focus();
        (await wait(selector)).click();
      };
      const settings = () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true }));
      const snap = async (name: string, selector: string) => {
        await wait(selector);
        await focus();
        await sleep(350);
        await focus();
        await invoke(`capture${name}`);
      };
      const agree = 'dialog[open] [value="yes"]';
      if (kev) {
        check = "settings";
        const entry = '[data-open="kev-4b-139fdd94-1001bb4d-mlx-bf16-r1"]';
        const step = (step: string) =>
          window.__TAURI__.core.invoke("shell", { action: "captureKev", step });
        // A digest of 9 GB and the first load take a while. The page shows each state itself.
        const load = 10 * 60_000;
        const select = async () => {
          await click(".model .use:enabled");
          await wait(".model .using");
        };
        settings();
        await click(".tabs .models:enabled");
        await click(entry);
        if (mode === "kev-offline") {
          await wait(".model .using", load);
          await snap("Restored", ".model .using");
          await step("scored");
          await step("restored");
          return await invoke("captureSample", "finish");
        }
        await snap("02", ".model .download");
        await step("untouched");
        await click(".model .download");
        await snap("03", ".model .track, .model .remove");
        await wait(".model .use:enabled", load);
        await snap("04", ".model .file-weight");
        await select();
        await snap("Model", ".model .using");
        await step("scored");
        await click(".model .remove:enabled");
        await click(agree);
        await snap("Removed", ".model .download");
        await step("removed");
        await click(".model .download");
        await wait(".model .use:enabled", load);
        await select();
        return await invoke("captureSample", "finish");
      }
      if (mode === "accept" || model) {
        check = "acceptance";
        const run = async (stage: string) => {
          const value = (await window.__TAURI__.core.invoke("shell", {
            action: "captureAcceptance",
            stage,
          })) as string;
          return (value ? JSON.parse(value) : []) as string[];
        };
        const row = (id: string) => `[data-row="${CSS.escape(id)}"]`;
        const approve = async (id: string) => {
          await click(`#listQueue .pend${row(id)}`);
          await click(`[data-card="${CSS.escape(id)}"] [data-approve]:enabled`);
          await wait(`#listQueue .done${row(id)}, [data-run="${CSS.escape(id)}"]`);
        };
        const back = async () => {
          const button = document.querySelector<HTMLElement>(".pane-back");
          if (button?.offsetWidth) button.click();
          await sleep(220);
        };
        if (model) {
          check = "settings";
          await click(".gear:not([data-control])");
          await click("[data-model]");
          const entry = ".library [data-open]";
          await click(entry);
          const secret = (await wait('.model input[type="password"]')) as HTMLInputElement;
          secret.value = crypto.randomUUID();
          secret.dispatchEvent(new Event("input"));
          await click(".flow .test:enabled");
          await wait('.model [role="status"]:not(:empty)');
          await checkAgent('.model [role="status"]', "Connected");
          await click(".model .test:enabled");
          await click(".model .use:enabled");
          await wait(".model .using");
          const disclosure = (await wait(".model .privacy")).textContent;
          await click(".model .edit");
          const inputs = document.querySelectorAll<HTMLInputElement>("[data-score]");
          for (const input of inputs) {
            input.value = "50";
            input.dispatchEvent(new Event("input"));
          }
          await click(".cutoffs .save:enabled");
          await click(agree);
          await wait(".model .edit");
          await click(".model .close");
          await click(".gear:not([data-control])");
          await snap("25", '[data-setting="automatic"]:enabled');
          const consent = (await wait("[data-recipient]")).textContent;
          if (
            !consent ||
            !(await wait(".preferences")).textContent?.includes(
              "return their results to your agents.",
            )
          )
            throw Error();
          await click('[data-setting="automatic"]');
          await wait(".cell .auto");
          if (!disclosure || document.querySelector("dialog[open]:not(.sheet-host)")) throw Error();
          await click(".preferences .help-auto");
          await snap("26", ".preferences .mode-help:not([hidden])");
          if (
            !(await wait(".preferences .mode-help")).textContent?.includes(
              "Write and Destructive always need your approval.",
            )
          )
            throw Error();
          await click(".preferences [data-close]");
          check = "acceptance";
          const reads = await run("auto");
          const read = reads[0];
          await wait(`#listQueue .done${row(read)}`);
          const held = reads[1];
          await click(`#listQueue .pend${row(held)}`);
          await snap("24", ".cs-auto:not(.fn) .finding");
          await run("delivered");
          await click(".gear:not([data-control])");
          await click("[data-model]");
          await click(entry);
          await snap("Model", ".model .replace");
          if (document.querySelector<HTMLElement>('.flow [role="alert"]')?.offsetHeight)
            throw Error();
          await click(".model .edit");
          await click(".model .reset");
          await click(".cutoffs .save:enabled");
          await click(agree);
          await wait(".model .edit");
          await click(".model .close");
          await wait(".cell");
          if (((await invoke("accesses")) as { automatic: string[] }).automatic.length)
            throw Error();
          return await invoke("captureSample", "finish");
        }
        const [one, two, three] = await run("start");
        await snap("Three", "#listQueue .pend + .pend + .pend");
        await checkAgent(`#listQueue ${row(one)} .ix-who`, "Codex CLI");
        await checkAgent(`#listQueue ${row(two)} .ix-who`, "Codex CLI");
        await checkAgent(`#listQueue ${row(three)} .ix-who`, "Claude Code");
        const stock = (await run("warehouse"))[3];
        await wait(".cell:nth-child(2) .count");
        await approve(one);
        await click(".cell:nth-child(2) .select");
        await wait(".cell:nth-child(2) [aria-current]");
        await approve(stock);
        if ((await wait(resultCell)).textContent !== "warehouse-only") throw Error();
        await click(".cell:first-child .select");
        await wait(".cell:first-child [aria-current]");
        await approve(two);
        await approve(three);
        await wait(`#listQueue .done${row(one)}`);
        await click(".cell:nth-child(2) .select");
        await wait(".cell:nth-child(2) [aria-current]");
        const edit = async (name: string, database: string) => {
          await click(".cell:nth-child(2) .plain");
          for (const [key, value] of Object.entries({ name, database })) {
            const input = (await wait(`.profile [name="${key}"]`)) as HTMLInputElement;
            input.value = value;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await click(".profile .btn:enabled");
          await wait(".cell:nth-child(2) [aria-current]");
          await sleep(350);
        };
        await edit("Stock", "gatekeeper_warehouse");
        await run("withdraw");
        await edit("Warehouse", "missing_warehouse");
        await run("changed");
        await wait('.bar .inspect [data-mark="lost"]');
        await click(".bar .inspect");
        await snap("38", "#details:not([hidden])");
        await edit("Warehouse", "gatekeeper_warehouse");
        const interrupted = (await run("restore"))[5];
        await click(".cell:first-child .select");
        await wait(".cell:first-child [aria-current]");
        await approve(interrupted);
        await run("interrupt");
        await sleep(4200);
        const last = (await run("reconnect"))[6];
        await back();
        await snap("12", `#listQueue .pend${row(last)}`);
        await run("sleep");
        await focus();
        await approve(last);
        await wait(`#listQueue .done${row(last)}`);
        await back();
        await click('[aria-controls="listAudit"]');
        await click(`#listAudit ${row(interrupted)}`);
        await snap("31", "#detailBody");
        if (!document.body.textContent?.includes("Check the database before trying again."))
          throw Error();
        await back();
        await click(`#listAudit ${row(three)}`);
        await snap("Restored", resultCell);
        await checkAgent("#detail .pd-name", "Claude Code");
        if ((await wait(resultCell)).textContent !== "billing-only") throw Error();
        for (const format of ["csv", "csv", "json"]) {
          const option = `[data-flyout-fmt="${format}"]`;
          (await wait(option))
            .closest(".flyout-wrap")!
            .querySelector<HTMLElement>("[data-flyout-trigger]")!
            .click();
          await click(option);
          await wait("#detail-grid:not(:has([aria-busy]))");
        }
        await run("export");
        return await invoke("captureSample", "finish");
      }
      if (mode === "desktop") {
        check = "hide";
        await invoke("captureSample", "read");
        const four = ".ix-row.pend + .ix-row.pend + .ix-row.pend + .ix-row.pend";
        await wait(four);
        await invoke("captureSample", "settings");
        await wait(".servicebox");
        await invoke("captureSample", "hide");
        await wait(`main:not(:has(.sheet-host[open])) ${four}`);
        await invoke("captureSample", "reopen");
        await snap("Reopened", four);
        check = "about";
        await invoke("captureSample", "about");
        await snap("57", "dialog.about");
        await click("button.licenses");
        await snap("Licenses", "dialog pre:not([hidden])");
        await click(".dismiss");
        check = "quit";
        await click(".ix-row.pend");
        await click("[data-approve]:enabled");
        await wait(".ix-row [data-run]");
        await invoke("captureSample", "quit");
        await snap("55", agree);
        await click("dialog button[autofocus]");
        await wait(".ix-row.done");
        await invoke("captureSample", "close");
        return await invoke("captureSample", "quit");
      }
      await invoke("captureSample", "read");
      await click(".ix-row.pend");
      await click("[data-approve]:enabled");
      await wait(".run-clock");
      await sleep(350);
      settings();
      await click('[data-state="running"] .control');
      await click(agree);
      await snap("48", ".confirm-change[open] button:only-child");
      if (!document.querySelector(".confirm-change h2")?.textContent?.includes("Billing"))
        throw Error();
      await click(agree);
      await click(".servicebox:not([inert]) .close");
      await wait("main:not(:has(.sheet-host[open])) .ix-row.done");
      await invoke("captureSample", "verify");
      settings();
      await snap("42", '[data-state="running"]');
      await click(".control");
      await snap("47", agree);
      await click(agree);
      await wait('body:not(:has(.confirm-change)) .servicebox[data-state="running"]:not([inert])');
      await invoke("captureSample", "close");
      await invoke("captureSample", "permission");
      await snap("06", '[data-state="permission"]');
      await invoke("captureSample", "login");
      await snap("Login", '[data-state="login"] .agents:enabled');
      await invoke("captureSample", "restart");
      await wait(agree);
      await click("dialog button[autofocus]");
      await wait('body:not(:has(dialog.confirm-change)) [data-state="login"] .control:focus');
      await click('[data-state="login"] .control');
      await wait('[data-state="running"]');
      await invoke("captureSample", "busy");
      await snap("46", '[data-state="busy"]');
      await click(".control");
      await click('[data-state="running"] .danger');
      await snap("49", agree);
      await click(agree);
      await snap("44", '[data-state="stopped"]');
      await click(".control");
      await wait('[data-state="running"]');
      return await invoke("captureSample", "finish");
    }
    const click = async (selector: string) => {
      await focus();
      const node = await wait(selector);
      if (node.dataset.row) clickedRow = node.dataset.row;
      node.click();
    };
    const multi = !!document.querySelector(".cell:nth-child(2)");
    if (multi) {
      await focus();
      await sleep(550);
      await invoke("capture20");
    }
    await invoke("captureSample", "read");
    await wait(".ix-row.pend");
    await sleep(600);
    await checkAgent(".ix-row.pend .ix-who", "Codex CLI");
    if (document.querySelector("aside:is(:hover, :focus-within)")) throw Error();
    await invoke("capture09");
    await click(".ix-row.pend:enabled");
    const approve = "[data-approve]:enabled";
    await wait(approve);
    await checkAgent("#queue .pd-name", "Codex CLI");
    await sleep(600);
    await invoke("capture10");
    // Late findings can replace the card during the capture.
    await click(approve);
    await wait(resultCell);
    await invoke("captureSample", "verify");
    await focus();
    await invoke("captureSample", "feedback");
    (await wait(".fb[data-drafts]")).click();
    (await wait(".draft-list [data-draft]")).click();
    await wait(".issue-draft .switch:checked");
    if (
      document.querySelector<HTMLInputElement>(".issue-draft [name=title]")?.value !== "Audit Trail"
    )
      throw Error("feedback draft");
    (await wait(".issue-draft .discard")).click();
    await wait(".fb:not([data-drafts])");
    await sleep(600);
    await checkAgent(".ix-row.done .ix-who", "Codex CLI");
    await checkAgent("#detail .pd-name", "Codex CLI");
    await invoke("capture11");
    check = "history";
    if (!(await invoke("offerUsage"))) throw Error("premature invitation");
    (await wait(innerWidth === 440 ? ".pane-back" : ".pane-close")).click();
    await wait(".invitation");
    await tick();
    await invoke("captureUsage");
    await focus();
    if (await invoke("offerUsage")) throw Error("unrecorded invitation");
    (await wait(".invitation .choices button")).click();
    await wait("#inbox:not(:has(.invitation))");
    (await wait('[aria-controls="listAudit"]')).click();
    await wait("#listAudit [data-row]");
    await checkAgent("#listAudit .act-sess-name", "Codex CLI");
    await sleep(450);
    await focus();
    await invoke("captureHistory");
    await click("[data-export-open]:not([hidden])");
    await click('.audit-export [value="json"]');
    await focus();
    await click(".audit-export .btn:enabled");
    await wait("body:not(:has(.audit-export[open]))");
    (await wait("#listAudit [data-row]")).click();
    await wait(resultCell);
    check = "export";
    await focus();
    for (const format of ["md", "csv", "csv", "json"]) {
      const option = `[data-flyout-fmt="${format}"]`;
      const trigger = (await wait(option))
        .closest(".flyout-wrap")!
        .querySelector<HTMLElement>("[data-flyout-trigger]")!;
      trigger.click();
      if (format === "json") {
        await sleep(400);
        await focus();
        await invoke("capture29");
      }
      await click(option);
      await wait("#detail-grid:not(:has([aria-busy]))");
      if (format === "md") {
        const icon = document.createElement("span");
        icon.innerHTML = checkIcon;
        if ((await wait("[data-flyout-ico]")).innerHTML !== icon.innerHTML) throw Error();
      }
    }
    await invoke("captureSample", "exports");
    (await wait("[data-result-zoom]")).click();
    (await wait("dialog[open] [data-result-grid] .open-row")).click();
    (await wait('.tabulator-col[tabulator-field="c0"]')).click();
    // Let Tabulator render the sorted split view before Escape resizes it again.
    await tick();
    await tick();
    const values = await wait(".row-values:focus");
    if (
      values.querySelector("dd")?.textContent !== "1" ||
      document.querySelectorAll(".row-step button:disabled").length !== 2
    )
      throw Error("result row");
    values.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await wait("dialog[open] .open-row:focus");
    (await wait("[data-results-close]")).click();
    check = "next";
    if (innerWidth === 440) (await wait(".pane-back")).click();
    (await wait('[aria-controls="listQueue"]')).click();
    await invoke("captureSample", "queue");
    await wait(".ix-row.pend + .ix-row.pend");
    const pending = document.querySelectorAll<HTMLButtonElement>(".ix-row.pend");
    await click(`.ix-row.pend[data-row="${pending[0]!.dataset.row}"]:enabled`);
    check = "start";
    await focus();
    (await wait("[data-approve]:enabled")).click();
    check = "move";
    await wait(`[data-card="${pending[1]!.dataset.row}"] [data-approve]:disabled`);
    check = "scroll";
    const pane = await wait("#detailBody");
    const sql = await wait(".card .sql");
    if (sql.scrollHeight <= sql.clientHeight && pane.scrollHeight <= pane.clientHeight)
      throw Error();
    sql.scrollTop = sql.scrollHeight;
    pane.scrollTop = pane.scrollHeight;
    const next = await wait("[data-approve]:enabled");
    next.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    if (next.matches(":disabled")) throw Error();
    check = "draft";
    await focus();
    (await wait("[data-deny-open]")).click();
    const draft = () =>
      wait(`[data-deny-input="${pending[1]!.dataset.row}"]`) as Promise<HTMLInputElement>;
    const reason = "Test the connection";
    (await draft()).value = reason;
    await wait(`.ix-row:not(.pend)[data-row="${pending[0]!.dataset.row}"]`);
    // Late findings can replace the field while preserving the focused draft.
    await focus();
    const input = await draft();
    if (document.activeElement !== input || input.value !== reason) throw Error();
    check = "retry draft";
    // Scripted input can exceed maxlength. The native guard must reject before touching the card.
    input.value = "x".repeat(141);
    input.setSelectionRange(2, 5);
    (await wait("[data-deny]")).click();
    await wait(".card > .cs-unparsed + .dbar [data-deny]:enabled");
    const retry = await draft();
    if (retry.value !== input.value || retry.selectionStart !== 2 || retry.selectionEnd !== 5)
      throw Error();
    retry.value = reason;
    retry.setSelectionRange(2, 5);
    for (const checked of [true, false]) {
      await focus();
      const gear = await wait(".gear");
      gear.click();
      const setting = '[data-setting="schemaAccess"]';
      (await wait(setting)).click();
      await wait(
        `.preferences:not([inert]) ${setting}${checked ? ":checked" : ":not(:checked)"}:enabled`,
      );
      (await wait(".preferences [data-close]")).click();
      const restored = await draft();
      if (
        document.activeElement !== gear ||
        restored.value !== retry.value ||
        restored.selectionStart !== 2 ||
        restored.selectionEnd !== 5
      )
        throw Error();
      // On narrow windows the open field and notice can wrap below the SQL.
      const statement = await wait(".card .sql");
      statement.scrollTop = statement.scrollHeight;
      pane.scrollTop = pane.scrollHeight;
      await wait("[data-approve]:enabled");
    }
    check = "reject";
    await focus();
    (await wait("[data-deny]")).click();
    await wait(`.ix-row:not(.pend)[data-row="${pending[1]!.dataset.row}"]`);
    await invoke("captureSample", "decisions");
    if (!multi) {
      const submit = async (sample: "create" | "update" | "again") =>
        JSON.parse((await invoke("captureSample", sample)) as string) as string[];
      // History can include the previous decision before the pending list catches up.
      const open = async (id: string) => {
        const request = CSS.escape(id);
        await click(`#listQueue .ix-row.pend[data-row="${request}"]:enabled`);
        await wait(`#queue [data-card="${request}"]`);
      };
      check = "arm";
      await focus();
      const [create] = await submit("create");
      await open(create);
      await wait(".approve.destructive:disabled");
      if (document.querySelector(".bar [data-choose]")) throw Error();
      await click(".cell .plain");
      await click('[data-setting="readOnly"]:checked');
      await click(".profile footer .btn[data-gesture]:enabled");
      const choose = async (mode: string) => {
        await click(".bar [data-mode-trigger]:enabled");
        await click(`.bar .mode-sheet:not([hidden]) [data-choose="${mode}"]:enabled`);
      };
      await choose("destructive");
      const field = (await wait(".typed input")) as HTMLInputElement;
      field.value = "gatekeeper_test";
      field.dispatchEvent(new Event("input"));
      await click("dialog[open] [value=yes][data-gesture]:enabled");
      await wait('.bar [data-chosen="destructive"]');
      await open(create);
      await click(".approve.destructive:enabled");
      await wait("#inbox:not(:has(.ix-row.pend))");
      check = "change";
      await choose("read");
      await wait('.bar [data-chosen="read"]');
      const [update] = await submit("update");
      await open(update);
      await wait(".approve.write:disabled");
      await choose("write");
      await click("dialog[open] [value=yes][data-gesture]:enabled");
      await click(".approve.write:enabled");
      check = "receipt";
      await wait(resultCell);
      await invoke("captureSample", "receipt");
      const [again, remove] = await submit("again");
      await wait(".ix-row.pend + .ix-row.pend");
      await open(again);
      await wait(".approve.write:enabled");
      await open(remove);
      await wait(".approve.destructive:disabled");
      check = "disconnect";
      await wait('.bar [data-chosen="write"]');
      await click(".bar .inspect");
      await click("#details .link-command");
      await wait('.bar [data-chosen="read"]');
      await wait('.bar [data-mark="off"]');
    }
    if (multi) {
      check = "settings";
      (await wait(".pane-close:not([hidden])")).click();
      (await wait(".gear")).click();
      const toggle = await wait('[data-setting="schemaAccess"]');
      await focus();
      if (toggle.matches(":checked")) throw Error();
      toggle.click();
      await wait('[data-setting="schemaAccess"]:checked:enabled');
      await sleep(600);
      await invoke("capture25");
      (await wait(".preferences [data-close]")).click();
      check = "targets";
      await invoke("captureSample", "targets");
      await focus();
      await wait(".cell:nth-child(2) .count");
      check = "billing";
      (await wait(".ix-row.pend")).click();
      await sleep(600);
      await invoke("captureBilling");
      await wait("[data-approve]:enabled");
      await sleep(700);
      if (getComputedStyle(await wait("[data-approve]")).visibility !== "visible") throw Error();
      await focus();
      await invoke("capture21");
      (await wait("[data-approve]:enabled")).click();
      await wait(".run-clock");
      await sleep(500);
      await invoke("capture23");
      check = "switch";
      (await wait(".cell:nth-child(2) .select")).click();
      await wait(".cell:nth-child(2) [aria-current]");
      await wait(".ix-row.pend");
      if (
        (await wait(".chip-name")).textContent !== "Warehouse" ||
        document.querySelector(".run-clock")
      )
        throw Error();
      await sleep(500);
      await invoke("capture22");
      (await wait(".ix-row.pend")).click();
      await focus();
      (await wait("[data-approve]:enabled")).click();
      if ((await wait(resultCell)).textContent !== "warehouse-only") throw Error();
      check = "sentinels";
      await sleep(4500);
      if ((await wait(resultCell)).textContent !== "warehouse-only") throw Error();
      await invoke("captureSample", "sentinels");
      (await wait(".cell:first-child .select")).click();
      await wait(".cell:first-child [aria-current]");
      (await wait(".ix-row.done")).click();
      if ((await wait(resultCell)).textContent !== "billing-only") throw Error();
    }
    await invoke("captureSample", "finish");
  } catch {
    await window.__TAURI__.core
      .invoke("shell", { action: "captureIssue", selector: lastSelector, clickedRow })
      .catch(() => {});
    await window.__TAURI__.core.invoke("shell", { action: "proofFailed", check });
  }
}

export async function prove() {
  const { invoke } = window.__TAURI__.core;
  const scenario = await invoke("shell", { action: "captureRead" });
  if (scenario) return proveRead(scenario);
  const wide = innerWidth === 1900 && innerHeight === 960;
  if (!wide && ((innerHeight > 761 && !defaultHeight()) || innerWidth < 440 || innerWidth > 1200))
    throw Error("geometry");
  if (
    document.body.inert ||
    document.querySelector(".loading-cover") ||
    !document.querySelector("header + main .sheet")
  )
    throw Error("launch reveal");
  for (const payload of [
    {},
    { action: "version", extra: true },
    { action: "unknown" },
    { action: "captureLoader", frame: 128 },
    { action: "captureLoader", frame: 0, extra: true },
    { action: "captureContext", extra: true },
    { action: "proofFailed", check: "unknown" },
    { action: "proofFailed", check: "timing", extra: true },
  ]) {
    if (
      await invoke("shell", payload).then(
        () => true,
        () => false,
      )
    )
      throw Error("unexpected IPC");
  }
  const policy = new Promise<string>((resolve) => {
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective.startsWith("script-src")) resolve(event.originalPolicy);
    });
  });
  const denied = document.createElement("script");
  denied.src = "data:text/javascript,";
  document.head.append(denied);
  const csp = await policy;
  if (!csp.includes("'wasm-unsafe-eval'") || /'unsafe-(eval|inline)'/.test(csp)) throw Error("CSP");
  if (!(await loadPgParser(wasmBytes))) throw Error("WASM");
  const parsed = readPg("SELECT 17 AS proof");
  const stmt = parsed && parsed !== "ambiguous" && parsed.tree.stmts?.[0]?.stmt;
  if (!stmt || !("SelectStmt" in stmt)) throw Error("parser");
  const grid = document.createElement("div");
  grid.style.position = "absolute";
  grid.style.visibility = "hidden";
  document.body.append(grid);
  const result = {
    fields: [{ name: "proof" }],
    rows: [{ proof: "17" }],
    rowCount: 1,
    truncated: false,
  };
  const table = mountResultGrid(grid, result, 180);
  await new Promise<void>((resolve) => table.on("tableBuilt", resolve));
  if (grid.querySelector(".tabulator-cell")?.textContent !== "17") throw Error("grid");
  table.destroy();
  grid.remove();
  async function fail(check: string): Promise<never> {
    await invoke("shell", { action: "proofFailed", check });
    throw Error(check);
  }
  async function snapshot(action: string) {
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (action === "captureOpen") await check(286);
    if (action === "capture41" && document.querySelector("aside")!.offsetWidth !== 76)
      return fail("collapse");
    await invoke("shell", { action }).catch(() => fail("snapshot"));
  }
  await snapshot("capture02");
  if (
    document.querySelector(".sheet .close, #listQueue") ||
    !document.querySelector(".sheet .btn:enabled")
  )
    throw Error("empty installation");
  const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const set = (key: string, value: string) => {
    const input = get<HTMLInputElement>(`[name="${key}"]`);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  async function click(selector: string, ready: string) {
    const button = get(selector);
    let clicked = false;
    for (let i = 0; i < 200; ++i) {
      if (!clicked && !button.disabled) {
        button.click();
        clicked = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (clicked && document.querySelector(ready) && !document.querySelector("[inert]")) return;
    }
    await fail("snapshot");
  }
  get(".sheet .btn").click();
  await snapshot("capture03");
  const canary = crypto.randomUUID();
  set(
    "url",
    `postgres://analyst:${canary}@db.example.com/ledger?options=${canary}&sslcert=${canary}`,
  );
  await click(".import", ".saved");
  if (document.body.innerHTML.includes(canary)) return fail("snapshot");
  await snapshot("capture36");
  get(".cancel").click();
  if (get(".sheet .close")) return fail("snapshot");
  get(".sheet .btn").click();
  set("url", `postgres://analyst:${canary}@db.example.com/ledger`);
  await click(".import", ".saved");
  await snapshot("capture04");
  set("name", "Billing");
  const mode = get<HTMLSelectElement>("select");
  mode.value = "disable";
  mode.dispatchEvent(new Event("input", { bubbles: true }));
  await snapshot("captureTLS");
  mode.value = "verify-full";
  mode.dispatchEvent(new Event("input", { bubbles: true }));
  const ca = get<HTMLInputElement>('[type="file"]');
  const data = new DataTransfer();
  data.items.add(new File([canary], "root.pem"));
  ca.files = data.files;
  ca.dispatchEvent(new Event("change"));
  if (get(".saved") || !get('[name="password"]')) return fail("snapshot");
  set("password", canary);
  for (const [id, readOnly] of [
    ["05", true],
    ["05a", false],
  ] as const) {
    if (get<HTMLInputElement>(".switch").checked !== readOnly) get(".switch").click();
    await click(".test", ".testresult");
    await snapshot(`capture${id}`);
  }
  set("name", "accounts");
  get(".tone-selector").click();
  get('#palette [data-color="Sky"]').click();
  get(".switch").click();
  // The first connection opens the default permissions step once.
  await click(".btn", ".first-step .keep");
  await click(".first-step .keep", ".cell");
  if (get(".cell").dataset.color !== "Sky" || get(".chip-name").textContent !== "Accounts")
    return fail("snapshot");
  const id = get(".cell").dataset.profile;
  get(".cell .plain").click();
  set("name", "Billing");
  await snapshot("capture32");
  await click(".btn", "main:not(:has(.profile)) .cell");
  if (get(".cell").dataset.profile !== id || get(".chip-name").textContent !== "Billing")
    return fail("snapshot");
  get(".cell .plain").click();
  for (const [selector, screen] of [
    [".forget", "34"],
    [".remove", "35"],
  ]) {
    await click(selector, ".confirm-change[open]");
    await snapshot(`capture${screen}`);
    get(".confirm-change[open] button").click();
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  get(".replace").click();
  await snapshot("capture33");
  set("password", canary.slice(0, 4));
  await click(".btn", ".confirm-change[open]");
  await snapshot("capture39");
  get(".confirm-change[open] button").click();
  await new Promise((resolve) => setTimeout(resolve, 80));
  set("password", canary);
  set("user", "unavailable");
  if (get<HTMLInputElement>('[name="password"]').value !== canary) return fail("snapshot");
  await click(".test", ".failure");
  await snapshot("capture37");
  get(".cancel").click();
  for (const name of ["Billing EU", "Billing US", "Orders EU", "Orders US"]) {
    get(".add button").click();
    get(".sheet .btn").click();
    set("name", name);
    set("host", "db.example.com");
    set("user", "analyst");
    set("database", "ledger");
    await click(".btn", "main:not(:has(.profile)) .cell");
  }
  const marks = [...document.querySelectorAll(".mark")].map((el) => el.textContent);
  if (marks.join() !== "B,BE,BU,OE,OU") return fail("snapshot");
  await click(".select", ".select[aria-current]");
  if (get(".chip-name").textContent !== "Billing") return fail("snapshot");
  const rail = document.querySelector("aside")!;
  const panel = document.querySelector<HTMLElement>(".gk")!;
  async function check(width: number) {
    const rect = panel.getBoundingClientRect();
    if (rect.left !== 76 || rect.width !== innerWidth - 76) return fail("panel moved");
    if (rail.offsetWidth === width) return;
    if (!document.hasFocus()) return fail("inactive window");
    if (width === 76 && rail.matches(":hover")) return fail("pointer over rail");
    return fail(width === 76 ? "collapse" : "expand");
  }
  await revealTogether(panel, async () => {
    await captureLoader(panel);
    return () => {};
  });
  await snapshot("captureRail");
  await check(76);
  const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 0.19;
  if (Number.parseFloat(getComputedStyle(rail).transitionDuration) !== duration)
    return fail("timing");
  get(".select").focus();
  const escaped = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), 5000);
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.isTrusted && event.key === "Escape") resolve(true);
      },
      { once: true },
    );
  });
  await snapshot("captureOpen");
  if (!(await escaped)) return fail("escape");
  const queue = document.querySelector<HTMLElement>("#listQueue")!;
  if (document.activeElement !== queue || getComputedStyle(queue).outlineStyle !== "none")
    return fail("focus");
  await click(".setup-link", ".setup");
  await snapshot("capture07");
  await click('[data-client="claude-code"]', '[data-client="claude-code"][aria-pressed="true"]');
  await snapshot("capture50");
  await click('[data-client="opencode"]', '[data-client="opencode"][aria-pressed="true"]');
  await snapshot("capture51");
  await click(".close", "#queue");
  const sample = async (sample: string) => {
    await invoke("shell", { action: "captureSample", sample });
    await new Promise((resolve) => setTimeout(resolve, 2000));
  };
  await sample("codex-cli");
  await snapshot("capture12");
  get(".add button").click();
  get(".sheet .btn").click();
  set("name", "Warehouse");
  set("host", "reports.example.com");
  set("user", "offline");
  set("database", "sales");
  await click(".btn", "main:not(:has(.profile)) .cell");
  await sample("warehouse");
  await snapshot("capture38");
  await sample("claude-code");
  await sample("opencode");
  await click(".setup-link", "[data-agent]");
  await snapshot("capture43");
  await click('[data-agent="0"]', ".access");
  if (document.querySelectorAll(".grantrow").length !== 2) return fail("snapshot");
  await snapshot("capture15");
  await click(".back", "[data-agent]");
  if (document.activeElement !== get('[data-agent="0"]')) return fail("focus");
  await click('[data-agent="0"]', ".access");
  await sample("close");
  await snapshot("capture16");
  await click("[data-withdraw]", ".confirm-change[open]");
  await snapshot("capture17");
  await click(
    ".confirm-change[open] .danger",
    ".grantrow:only-of-type, .access:not(:has([data-withdraw='1']))",
  );
  await snapshot("capture18");
  await click(".revoke", ".confirm-change[open]");
  await snapshot("capture19");
  await click(".confirm-change[open] .danger", ".roster");
  await click(".close", "#queue");
  await snapshot("capture41");
}
