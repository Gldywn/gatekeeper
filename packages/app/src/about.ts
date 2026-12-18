import license from "../../../LICENSE?raw";
import notices from "../../plugin/public/THIRD-PARTY-NOTICES.txt?raw";
import logo from "../../plugin/src/assets/gatekeeper-logo.svg";
import { escapeName } from "../../plugin/src/html";
import { xIcon } from "../../plugin/src/icons";

export function about(version: string) {
  const dialog = document.createElement("dialog");
  dialog.className = "confirm-change about";
  dialog.setAttribute("aria-label", "About Gatekeeper");
  dialog.innerHTML = `<button class="dismiss" aria-label="Close">${xIcon}</button><img alt="" src="${logo}"><h2>Gatekeeper</h2><p>Version ${escapeName(version)}</p><a class="licenses" href="https://github.com/Gldywn/gatekeeper/releases">Release notes</a><button class="licenses">Licenses</button><pre hidden tabindex="0"></pre>`;
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.querySelector<HTMLButtonElement>(".dismiss")!.onclick = () => dialog.close();
  dialog.querySelector<HTMLAnchorElement>("a.licenses")!.onclick = (event) => {
    event.preventDefault();
    void window.__TAURI__.core
      .invoke("shell", { action: "releaseNotes" })
      .catch(() => console.error("Could not open release notes"));
  };
  const show = dialog.querySelector<HTMLButtonElement>("button.licenses")!;
  show.onclick = () => {
    const text = dialog.querySelector("pre")!;
    text.textContent = `${license}\n${notices.slice(notices.indexOf("==="))}`;
    text.hidden = false;
    show.hidden = true;
    text.focus();
  };
  dialog.showModal();
}
