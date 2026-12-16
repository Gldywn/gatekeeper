import "../../plugin/src/style.css";
import "./style.css";
import { botIcon } from "../../plugin/src/icons";
import { connection } from "./connection";
import { queue } from "./queue";

declare global {
  interface Window {
    __TAURI__: { core: { invoke(command: string, args: object): Promise<unknown> } };
  }
}

async function start() {
  const main = document.querySelector("main")!;
  const title = document.querySelector("header")!;
  const version = await window.__TAURI__.core.invoke("shell", { action: "version" });
  if (typeof version !== "string") throw Error("missing build version");
  const inbox = queue(version);
  function showQueue() {
    main.innerHTML = inbox;
    title.insertAdjacentHTML(
      "beforeend",
      `<button class="plain" type="button" disabled>${botIcon}Agent setup</button>`,
    );
    const add = main.querySelector<HTMLButtonElement>(".add button")!;
    add.onclick = () => showConnection(true);
    add.focus();
  }
  function showConnection(focus = false) {
    title.querySelector("button")?.remove();
    main.innerHTML = connection;
    const close = main.querySelector("button")!;
    close.onclick = showQueue;
    if (focus) close.focus();
  }
  showConnection();
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && main.querySelector(".sheet")) showQueue();
  });
  if (import.meta.env.MODE === "proof") await (await import("./proof")).prove();
}
void start();
