import "../../plugin/src/style.css";
import "./style.css";
import { botIcon } from "../../plugin/src/icons";
import { connection } from "./connection";
import { queue } from "./queue";
import { revealTogether } from "./readiness";

declare global {
  interface Window {
    __TAURI__: { core: { invoke(command: string, args: object): Promise<unknown> } };
  }
}

function mount(inbox: string) {
  document.body.replaceChildren(document.querySelector("template")!.content);
  const main = document.querySelector("main")!;
  const title = document.querySelector("header")!;
  function showQueue(focus = true) {
    main.innerHTML = inbox;
    title.insertAdjacentHTML(
      "beforeend",
      `<button class="plain" type="button" disabled>${botIcon}Agent setup</button>`,
    );
    const add = main.querySelector<HTMLButtonElement>(".add button")!;
    add.onclick = () => showConnection(true);
    if (focus) add.focus();
  }
  function showConnection(focus = false) {
    title.querySelector("button")?.remove();
    main.innerHTML = connection;
    const close = main.querySelector("button")!;
    close.onclick = (event) => showQueue(event.detail === 0);
    if (focus) close.focus();
  }
  showConnection();
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (main.querySelector(".sheet")) showQueue();
    else if (main.querySelector("aside:focus-within"))
      main.querySelector<HTMLElement>("#queue")?.focus();
  });
}

async function start() {
  await revealTogether(document.body, async () => {
    const [version] = await Promise.all([
      window.__TAURI__.core.invoke("shell", { action: "version" }),
      Promise.allSettled([
        document.fonts.load('13px "Gatekeeper Geist"'),
        document.fonts.load('12px "Gatekeeper Geist Mono"'),
      ]),
      import.meta.env.MODE === "proof" && innerWidth === 1200 && innerHeight === 800
        ? import("./proof").then(({ captureLoader }) => captureLoader())
        : undefined,
    ]);
    if (typeof version !== "string") throw Error("missing build version");
    const inbox = queue(version);
    return () => mount(inbox);
  });
  if (import.meta.env.MODE === "proof") await (await import("./proof")).prove();
}
void start();
