// The fixture host first: the window asks it for its version and profiles as it loads.
import { desktop, invalidCommandReply } from "./host";
import "../src/main";
import clouds from "../../service/src/cloud-models.json";
import type { ConnectionFailure } from "../src/controls";
import { concernsCertificate } from "../src/trust";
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
    if (view === "url") {
      await click("main .btn");
      if (scenario.kept) await choose("verify-full");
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
      if (!scenario.stage) return;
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
      const editing = (invalid || trust) && scenario.profiles;
      await click(editing ? ".cell .plain" : "main .btn");
      const cause = (scenario.cause ?? undefined) as ConnectionFailure["cause"];
      // Only verify-full looks at a certificate, and a person has to choose it.
      if (
        trust ||
        invalid === "ca" ||
        invalid === "serverName" ||
        cause === "verification" ||
        concernsCertificate(cause)
      )
        await choose("verify-full");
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
              trust === "blank" || trust === "name-blank" ? "" : crypto.randomUUID().slice(0, 10),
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
    else {
      await click(".ix-row.pend");
      if (view === "confirm") await click("[data-approve]");
      if (view === "menu") await click(".bar [data-mode-trigger]");
      if (view === "help") await click(".bar .help-auto");
      if (view === "status") await click(".bar .inspect");
    }
  };
  void show();
}
