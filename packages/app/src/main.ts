import "../../plugin/src/style.css";
import "./style.css";
import { connection } from "./connection";

declare global {
  interface Window {
    __TAURI__: { core: { invoke(command: string, args: object): Promise<unknown> } };
  }
}

const main = document.querySelector("main")!;
main.innerHTML = connection;
function close() {
  void window.__TAURI__.core.invoke("shell", { action: "close" });
}
main.querySelector("button")!.addEventListener("click", close);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") close();
});
