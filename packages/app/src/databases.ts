import { escapeName } from "../../ui/src/html";
import {
  alertTriangleIcon,
  checkIcon,
  clockIcon,
  dbCylinderIcon,
  historyIcon,
} from "../../ui/src/icons";
import type { Profile } from "./profile";
import { sendKey } from "./readiness";

const search =
  '<label class="ct-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6"/></svg><input type="search" aria-label="Search databases" placeholder="Search databases" autocomplete="off" spellcheck="false" aria-controls="choices"></label>';
const notice = (text: string, alert = false) =>
  `<div class="notice" role="${alert ? "alert" : "status"}">${alert ? alertTriangleIcon : ""}<span>${text}</span></div>`;

export function databases(pop: HTMLElement, profile: Profile, refresh: () => void) {
  const request = (database?: string) => ({
    action: database ? "switchDatabase" : "databases",
    profileId: profile.profileId,
    editId: profile.editId,
    window: profile.window,
    ...(database && { database }),
  });
  let pending: string | undefined;
  let running = false;
  let update = () => {};
  let generation = 0;

  async function load(keyboard: boolean) {
    const group = pop.querySelector<HTMLElement>(".db-group");
    if (!group || pop.hidden || pending) return;
    const turn = ++generation;
    const access = profile.window;
    const current = () =>
      turn === generation && group.isConnected && !pop.hidden && profile.window === access;
    const heading = `<div class="db-heading ct-heading">${dbCylinderIcon}Databases</div>`;
    group.innerHTML = heading + notice("Loading databases…");
    const result = (await window.__TAURI__.core.invoke("shell", request()).catch(() => null)) as {
      databases: string[];
    } | null;
    if (!current()) return;
    const focus = keyboard && document.activeElement === pop.previousElementSibling;
    if (!result?.databases) {
      group.innerHTML =
        heading +
        notice("The database list did not load.", true) +
        `<button class="link-command">${historyIcon}Retry</button>`;
      const retry = group.querySelector("button")!;
      retry.onclick = () => void load(true);
      if (focus) retry.focus();
      return;
    }
    const names = result.databases;
    group.innerHTML =
      heading +
      (names.length >= 7 ? search : "") +
      '<div role="group" aria-label="Databases" id="choices" class="db-list ct-options"></div><div class="db-notes"></div>';
    const list = group.querySelector<HTMLElement>(".db-list")!;
    const input = group.querySelector("input");
    const notes = group.querySelector<HTMLElement>(".db-notes")!;
    const rows = () => Array.from(list.querySelectorAll("button"));
    let error = "";
    function render() {
      const was = rows().indexOf(document.activeElement as HTMLButtonElement);
      const filter = input?.value.trim().toLowerCase() ?? "";
      const top = list.scrollTop;
      list.replaceChildren();
      for (const name of names) {
        if (!name.toLowerCase().includes(filter)) continue;
        const active = name === profile.database;
        const saved = name === (profile.defaultDatabase ?? profile.database);
        const switching = name === pending;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "db-line link-command";
        if (active) row.setAttribute("aria-current", "true");
        if (active || pending || running) row.setAttribute("aria-disabled", "true");
        if (switching) row.dataset.switching = "";
        row.setAttribute(
          "aria-label",
          name +
            (active ? ", active" : "") +
            (saved ? ", default" : "") +
            (switching ? ", switching" : ""),
        );
        row.innerHTML =
          (active ? checkIcon : switching ? clockIcon : "") +
          `<code>${escapeName(name).replaceAll("_", "_<wbr>")}</code>` +
          (switching ? "<small>Switching…</small>" : saved ? "<small>Default</small>" : "");
        if (!active && !pending && !running) {
          const body = request(name);
          row.dataset.gesture = JSON.stringify(body);
          row.onclick = async () => {
            if (!current() || running || pending) return;
            pending = name;
            error = "";
            render();
            const reply = (await window.__TAURI__.core.invoke("shell", body).catch(() => null)) as {
              busy?: boolean;
              ok?: boolean;
            } | null;
            pending = undefined;
            refresh();
            if (reply?.ok) return;
            error = reply?.busy
              ? notice("Wait for the running query to finish.")
              : notice(
                  `Couldn’t switch to <code>${escapeName(name)}</code>. <code>${escapeName(profile.database)}</code> is still active.`,
                  true,
                );
            if (current()) render();
          };
        }
        list.append(row);
      }
      if (!list.childElementCount) list.innerHTML = notice("No matching databases");
      list.scrollTop = top;
      notes.innerHTML = running ? notice("Wait for the running query to finish.") : error;
      if (was >= 0) rows()[was]?.focus({ preventScroll: true });
      const foot = pop.querySelector<HTMLButtonElement>(".probe-foot button");
      if (foot) foot.disabled = !!pending;
      const edit = pop.querySelector<HTMLButtonElement>(".edit-name");
      if (edit) edit.disabled = !!pending || running;
    }
    update = () => {
      error = "";
      if (current()) render();
    };
    if (input) input.oninput = render;
    group.onkeydown = (e) => {
      const choices = rows();
      const i = choices.indexOf(e.target as HTMLButtonElement);
      if (e.target === input && sendKey(e)) {
        e.preventDefault();
        if (choices.length === 1) choices[0].click();
        else choices[0]?.focus();
        return;
      }
      if (!choices.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      if (i < 0 && (e.target !== input || ["Home", "End"].includes(e.key))) return;
      e.preventDefault();
      if (e.key === "ArrowUp" && i === 0 && input) return input.focus();
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? choices.length - 1
            : e.key === "ArrowDown"
              ? (i + 1) % choices.length
              : i < 1
                ? choices.length - 1
                : i - 1;
      choices[next].focus();
    };
    render();
    const active = list.querySelector<HTMLElement>("[aria-current]");
    if (active) list.scrollTop = Math.max(0, active.offsetTop - list.offsetTop - 68);
    if (focus) (input ?? active)?.focus();
  }
  return {
    load,
    busy(value: boolean) {
      if (value !== running) {
        running = value;
        update();
      }
    },
  };
}
