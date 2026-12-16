import "../../plugin/src/style.css";
import "./style.css";
import "./profile.css";
import "./agents.css";
import { botIcon } from "../../plugin/src/icons";
import { accesses, presence, type Roster } from "./access";
import { connection } from "./connection";
import { type Directory, editProfile, type Profile } from "./profile";
import { queue, sidebar } from "./queue";
import { cells } from "./rail";
import { revealTogether } from "./readiness";
import { setup } from "./setup";

declare global {
  interface Window {
    __TAURI__: { core: { invoke(command: string, args: object): Promise<unknown> } };
  }
}

function mount(version: string, profiles: Profile[]) {
  document.body.replaceChildren(document.querySelector("template")!.content);
  const main = document.querySelector("main")!;
  const title = document.querySelector("header")!;
  let selected = profiles[0]?.profileId;
  let roster: Roster = { agents: [], lost: [] };
  function renderPresence() {
    const p = profiles.find((p) => p.profileId === selected);
    presence(main, roster, p, () => edit(p));
  }
  let pending = false;
  async function refresh() {
    if (pending || !main.querySelector(".gk")) return;
    pending = true;
    try {
      roster = (await window.__TAURI__.core.invoke("shell", { action: "accesses" })) as Roster;
      renderPresence();
    } finally {
      pending = false;
    }
  }
  setInterval(() => void refresh().catch(() => {}), 750);
  function showQueue(focus = true) {
    main.innerHTML = `${sidebar}<div class="gk"></div>`;
    const list = main.querySelector<HTMLElement>(".cells")!;
    const panel = main.querySelector<HTMLElement>(".gk")!;
    const current = profiles.find((p) => p.profileId === selected) ?? profiles[0];
    selected = current?.profileId;
    list.innerHTML = cells(profiles, selected);
    panel.innerHTML = queue(version, current);
    list.onclick = (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      const id = button?.closest<HTMLElement>(".cell")?.dataset.profile;
      const profile = profiles.find((p) => p.profileId === id);
      if (!button || !profile) return;
      if (button.matches(".plain")) return edit(profile);
      void revealTogether(panel, async () => {
        const content = queue(version, profile);
        return () => {
          panel.innerHTML = content;
          selected = profile.profileId;
          renderPresence();
          list.querySelector("[aria-current]")?.removeAttribute("aria-current");
          button.setAttribute("aria-current", "true");
        };
      });
    };
    title.insertAdjacentHTML(
      "beforeend",
      `<button class="plain setup-link" type="button" ${selected ? "" : "disabled"}>${botIcon}Agent setup</button>`,
    );
    const opener = title.querySelector<HTMLButtonElement>(".setup-link")!;
    opener.onclick = () => {
      const active = profiles.find((p) => p.profileId === selected);
      if (!active && !roster.agents.length) return;
      opener.remove();
      const back = () => {
        showQueue(false);
        title.querySelector<HTMLElement>(".setup-link")?.focus();
      };
      const connect = () => active && setup(main, active, back);
      if (roster.agents.length) accesses(main, profiles, connect, back);
      else connect();
    };
    renderPresence();
    const add = main.querySelector<HTMLButtonElement>(".add button")!;
    add.onclick = () => showConnection(true);
    if (focus) (list.querySelector<HTMLElement>("[aria-current]") ?? add).focus();
  }
  function edit(profile?: Profile) {
    title.querySelector("button")?.remove();
    editProfile(main, profile, (saved?: Directory) => {
      if (saved) {
        profiles = saved.profiles;
        selected = saved.profileId ?? selected;
      }
      showQueue(!saved);
    });
  }
  function showConnection(focus = false) {
    title.querySelector("button")?.remove();
    main.innerHTML = connection;
    const close = main.querySelector("button")!;
    close.onclick = (event) => showQueue(event.detail === 0);
    main.querySelector<HTMLButtonElement>(".btn")!.onclick = () => edit();
    if (focus) close.focus();
  }
  if (profiles.length) showQueue(false);
  else showConnection();
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || document.querySelector("dialog[open], [inert]")) return;
    if (main.querySelector(".flow"))
      return main.querySelector<HTMLButtonElement>(".close")!.click();
    if (main.querySelector(".profile"))
      return main.querySelector<HTMLButtonElement>(".cancel")!.click();
    if (main.querySelector(".sheet")) showQueue();
    else if (main.querySelector("aside:focus-within"))
      main.querySelector<HTMLElement>("#queue")?.focus();
  });
}

async function start() {
  await revealTogether(document.body, async () => {
    const [version, profiles] = await Promise.all([
      window.__TAURI__.core.invoke("shell", { action: "version" }),
      window.__TAURI__.core.invoke("shell", { action: "profiles" }) as Promise<Profile[]>,
      Promise.allSettled([
        document.fonts.load('13px "Gatekeeper Geist"'),
        document.fonts.load('12px "Gatekeeper Geist Mono"'),
      ]),
      import.meta.env.MODE === "proof" && innerWidth === 1200 && innerHeight === 800
        ? import("./proof").then(({ captureLoader }) => captureLoader())
        : undefined,
    ]);
    if (typeof version !== "string") throw Error("missing build version");
    return () => mount(version, profiles);
  });
  if (import.meta.env.MODE === "proof") await (await import("./proof")).prove();
}
void start();
