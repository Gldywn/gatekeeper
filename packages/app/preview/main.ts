// The fixture host first: the window asks it for its version and profiles as it loads.
import { desktop, invalidCommandReply } from "./host";
import "../src/main";
import clouds from "../../service/src/cloud-models.json";
import { scenario } from "./fixtures";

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
    if (view === "ask") {
      document.hasFocus = () => true;
      if (scenario.away === "recipient") return (await import("./absence")).recipient();
      if (scenario.first !== "ask") await click('[aria-controls="listAsk"]');
      if (scenario.ask === "list") {
        await find("#listAsk [data-open]");
        await click(".pane-back");
      } else if (
        scenario.ask &&
        !["none", "start", "new", "ready", "auto", "looking", "generating"].includes(scenario.ask)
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
        if (scenario.away) return (await import("./absence")).play(scenario.away);
        if (scenario.ask === "reveal") {
          const sql = await find(".turn:nth-child(2) .card .sql");
          const pane = await find<HTMLElement>("#detailBody");
          // Leave the end below the pane. Only the shrinking card can reveal it.
          pane.scrollTop +=
            sql.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom - 50;
          await click(".turn:first-child [data-reject]");
          await find(".turn:first-child .query-receipt");
          await find(".turn:nth-child(2) [data-approve]");
        }
        if (
          scenario.stage === "settle" ||
          scenario.stage === "clamp" ||
          scenario.stage === "finish"
        ) {
          const sql = await find<HTMLElement>(".turn:nth-child(2) .card .sql");
          const section = sql.closest<HTMLElement>(".review-slot")!;
          section.scrollIntoView({ block: "center" });
          section.scrollTop = section.scrollHeight;
          sql.scrollTop = sql.scrollHeight;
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
          if (button.getBoundingClientRect().top === top || !button.disabled)
            throw Error("Missing hold on the next request");
          await find(".turn:nth-child(2) [data-approve]");
          button.scrollIntoView({ block: "center" });
          pane.dataset.settled = "";
        }
        if (scenario.stage === "menu") await click(".pane-back");
        if (scenario.ask === "fold") {
          await find(".turn:nth-child(5) .grid-slot");
          for (const button of document.querySelectorAll<HTMLButtonElement>(
            ".turn:not(:last-child) .row-toggle",
          ))
            button.click();
        }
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
          const agent = scenario.agent?.startsWith("claude") ? "Claude" : "Codex";
          statusLine(button.closest(".turn") ?? button, busy(agent), "draft");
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
