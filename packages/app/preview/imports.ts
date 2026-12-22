import "./imports.css";
import {
  alertTriangleIcon,
  checkIcon,
  chevronRight,
  downloadIcon,
  keyIcon,
  xCircleIcon,
} from "../../ui/src/icons";
import { connectionName } from "../../ui/src/render/connection";
import { heading } from "../src/appearance";
import { glyph } from "../src/models";
import { type Directory, editProfile, type Profile } from "../src/profile";
import { type Candidate, candidates, scenario } from "./fixtures";
import { finishImport } from "./host";

const button = (root: HTMLElement, selector: string) =>
  root.querySelector<HTMLButtonElement>(selector)!;

function edit(
  main: HTMLElement,
  row: Candidate,
  profiles: Profile[],
  close: (saved?: Directory) => void,
) {
  editProfile(main, undefined, close, { ...row, token: null, ignored: [] }, row.color);
  const input = (name: string) => main.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  // The source is already chosen. Keep the URL warning's place above the details.
  main.querySelector(".paste")!.parentElement!.remove();
  const notes = [];
  if (row.tls !== "disable") notes.push("TLS now checks the server certificate and name.");
  if (row.certificate) notes.push("Choose the CA certificate again.");
  if (row.clientKey) notes.push("The client certificate and key were left out.");
  main.querySelector(".rule")!.outerHTML = notes.length
    ? `<div class="warning">${alertTriangleIcon}<span>${notes.join("<br>")}</span></div>`
    : "";
  main.querySelector<HTMLInputElement>(".switch")!.checked = row.readOnly;

  const password = input("password");
  const label = password.previousElementSibling!;
  label.className = "password-prompt";
  label.innerHTML = `${keyIcon}Enter your password`;
  password.placeholder = "";
  password.setAttribute("aria-describedby", "keychain");
  main.querySelector(".credentials .set-note")!.id = "keychain";
  const name = input("name");
  const save = button(main, ".btn");
  const conflict = document.createElement("div");
  conflict.className = "warning failure";
  conflict.id = "name-conflict";
  conflict.setAttribute("role", "alert");
  conflict.innerHTML = `${xCircleIcon}<b>This name is already in use.</b>`;
  const check = () => {
    const value = name.value.trim().replace(/^./u, (c) => c.toUpperCase());
    if (profiles.some((p) => p.name === value)) {
      if (!conflict.isConnected) name.closest(".formrow")!.after(conflict);
      name.setAttribute("aria-describedby", conflict.id);
      name.setAttribute("aria-invalid", "true");
      if (!save.disabled) save.disabled = true;
    } else {
      name.removeAttribute("aria-describedby");
      name.removeAttribute("aria-invalid");
      conflict.remove();
    }
  };
  main.querySelector(".profile")!.addEventListener("input", check);
  // Test connection revalidates the form without an input event.
  new MutationObserver(check).observe(save, { attributeFilter: ["disabled"] });
  check();
  const missing = ["name", "host", "port", "database", "user"]
    .map(input)
    .find((field) => !field.value);
  const next = row.certificate ? button(main, ".choose") : password;
  (conflict.isConnected ? name : (missing ?? next)).focus();
}

function browse(
  main: HTMLElement,
  offer: HTMLButtonElement,
  source: string,
  view: string,
  profiles: Profile[],
) {
  const chooser = offer.closest<HTMLElement>(".engine-list")!;
  const rows = candidates(view);
  const added = new Map<Candidate, Profile>();
  let saved: Directory | undefined;
  const list = document.createElement("section");
  list.className = "sheet flow imports";
  list.setAttribute("aria-labelledby", "heading");
  const skipped =
    view === "empty" || view === "mixed" || view === "standard"
      ? "Skipped 2 SSH tunnels and 3 connections to other database types."
      : "";
  const problem =
    view === "unreadable"
      ? "Couldn’t read this file."
      : view === "unknown"
        ? "This file format isn’t supported."
        : "";
  const filter =
    rows.length > 8
      ? `<label class="filter">${glyph("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6")}<input type="search" aria-label="Search connections" placeholder="Search connections"></label>`
      : "";
  list.classList.add(problem ? "servicebox" : "catalog");
  list.innerHTML = `${heading(`Import connections<small>${source}</small>`)}
    <div class="flowbody">
    ${
      problem
        ? `<div class="warning failure" role="alert">${xCircleIcon}<b>${problem}</b></div>`
        : rows.length
          ? `${filter}<div class="bunch"></div>`
          : "<strong>No connections to import</strong>"
    }
    ${skipped ? `<p>${skipped}</p>` : ""}
    ${view === "limited" ? "<p>Only the first 40 connections are shown.</p>" : ""}
    </div>
    ${rows.length ? '<footer><span role="status">Passwords aren’t imported.</span><button class="btn approve write" hidden>Done</button></footer>' : ""}`;
  function leave() {
    if (!saved) {
      main.replaceChildren(chooser);
      offer.focus();
      return;
    }
    finishImport(saved);
    button(chooser, ".btn").click();
  }
  button(list, ".close").onclick = leave;
  main.replaceChildren(list);
  if (!rows.length) {
    button(list, ".close").focus();
    return;
  }
  const done = button(list, ".btn");
  done.onclick = leave;
  const group = list.querySelector<HTMLElement>(".bunch")!;
  const search = list.querySelector<HTMLInputElement>("input");
  function paint() {
    const query = search?.value.trim().toLowerCase() ?? "";
    group.replaceChildren();
    for (const [i, row] of rows.entries()) {
      const match = profiles.some(
        (p) =>
          p.host === row.host &&
          p.port === row.port &&
          p.database === row.database &&
          p.user === row.user,
      );
      const item = added.get(row);
      const { name, host, port } = item ?? row;
      const address = `${host}:${port}`;
      if (!`${name} ${address}`.toLowerCase().includes(query)) continue;
      const state = item
        ? "Added"
        : row.unsupported
          ? "Not supported yet"
          : match
            ? "May already exist"
            : !row.database || row.certificate || profiles.some((p) => p.name === row.name)
              ? "Needs details"
              : "Ready";
      const line = document.createElement("button");
      line.className = "lined";
      line.dataset.row = String(i);
      line.disabled = !!item || !!row.unsupported;
      line.innerHTML = `${connectionName(item ?? { name, settings: { color: row.color } }, address)}
        <small>${state}</small>${item ? checkIcon : row.unsupported ? "" : chevronRight}`;
      const technical = line.querySelector(".technical")!;
      technical.removeAttribute("aria-label");
      technical.querySelector("svg")!.remove();
      if (row.unsupported) line.querySelector(".chip-name")!.append(` (${row.unsupported})`);
      line.onclick = () => {
        const top = group.scrollTop;
        edit(main, row, profiles, (result) => {
          main.replaceChildren(list);
          if (!result) {
            group.scrollTop = top;
            line.focus();
            return;
          }
          profiles = result.profiles;
          saved = { profiles, profileId: saved?.profileId ?? result.profileId };
          added.set(row, profiles.find((p) => p.profileId === result.profileId)!);
          paint();
          group.scrollTop = top;
          const available = Array.from(group.querySelectorAll<HTMLButtonElement>("button:enabled"));
          const next = available.find((b) => Number(b.dataset.row) > i) ?? available[0];
          const target = next ?? (search?.value ? search : done);
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: "nearest" });
        });
      };
      group.append(line);
    }
    if (!group.childElementCount) group.innerHTML = '<p class="lined">No matching connections</p>';
    if (added.size) {
      const status = list.querySelector<HTMLElement>('[role="status"]')!;
      status.innerHTML = `${checkIcon}${added.size} connection${added.size === 1 ? "" : "s"} added`;
      done.hidden = false;
    }
  }
  if (search) search.oninput = paint;
  paint();
  (search ?? button(group, "button:enabled") ?? button(list, ".close")).focus();
}

function importPreview(view: string) {
  const sources = [{ name: "Beekeeper Studio", view }];
  if (view === "two") sources.push({ name: "pg_service.conf", view: "one" });
  const attach = () => {
    const chooser = document.querySelector<HTMLElement>(".engine-list");
    if (!chooser || chooser.querySelector(".import-offers")) return;
    const main = chooser.parentElement!;
    const offers = document.createElement("div");
    offers.className = "import-offers";
    for (const source of sources) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "plain";
      link.innerHTML = `${downloadIcon}Import from ${source.name}`;
      link.onclick = async () => {
        const profiles = (await window.__TAURI__.core.invoke("shell", {
          action: "profiles",
        })) as Profile[];
        if (link.isConnected) browse(main, link, source.name, source.view, profiles);
      };
      offers.append(link);
    }
    chooser.querySelector("footer")!.prepend(offers);
  };
  new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
  attach();
}

if (scenario.imports) importPreview(scenario.imports);
