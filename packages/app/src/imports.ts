import { checkIcon, chevronRight, downloadIcon } from "../../ui/src/icons";
import { connectionName } from "../../ui/src/render/connection";
import { heading } from "./appearance";
import { glyph } from "./models";
import { traceCheck } from "./motion";
import { type Candidate, type Directory, editProfile, type Profile } from "./profile";
import { vignette } from "./queue";
import { revealTogether } from "./readiness";

export type ImportList =
  | { connections: Candidate[]; leftOut: boolean; truncated: boolean }
  | { error: "unreadable" | "unknownFormat" };

export async function offerImport(
  main: HTMLElement,
  profiles: Profile[],
  finish: (saved: Directory) => void,
) {
  const chooser = main.querySelector<HTMLElement>(".engine-list")!;
  const { invoke } = window.__TAURI__.core;
  const available = await invoke("shell", { action: "importOffer" }).catch(() => false);
  if (!available || !chooser.isConnected) return;
  chooser.insertAdjacentHTML(
    "beforeend",
    `<div class="bunch import-offers"><button class="lined">${downloadIcon}Import from Beekeeper Studio${chevronRight}</button></div>`,
  );
  const offer = chooser.querySelector<HTMLButtonElement>(".import-offers button")!;
  offer.onclick = () =>
    revealTogether(chooser, async () => {
      const result = (await invoke("shell", { action: "importList" }).catch(() => ({
        error: "unreadable",
      }))) as ImportList;
      return () =>
        browse(main, result, profiles, (saved) => {
          if (saved) return finish(saved);
          main.replaceChildren(chooser);
          offer.focus();
        });
    });
}

export function importRow(row: Candidate, profiles: Profile[], saved?: Profile) {
  const { name, host, port, database } = saved ?? row;
  const address = host && port ? `${host.includes(":") ? `[${host}]` : host}:${port}` : host;
  const match = profiles.some(
    (p) =>
      p.host === host &&
      p.port === port &&
      (p.defaultDatabase ?? p.database) === database &&
      p.user === row.user,
  );
  const state = saved ? "Added" : match ? "May already exist" : "Import";
  const title = name || database || host || "Connection name";
  const identity = connectionName(
    { name: title, tag: saved?.tag, readOnly: saved?.readOnly ?? row.readOnly },
    { address },
  );
  return {
    text: `${title} ${address}`,
    html: `${identity}<small>${state}</small>${saved ? checkIcon : chevronRight}`,
  };
}

function browse(
  main: HTMLElement,
  result: ImportList,
  profiles: Profile[],
  close: (state?: Directory) => void,
) {
  const rows = "connections" in result ? result.connections : [];
  const notes = [];
  if ("connections" in result) {
    if (result.leftOut) notes.push("Only PostgreSQL connections without an SSH tunnel are shown.");
    if (result.truncated) notes.push("Only the first 500 connections were read.");
  }
  const title =
    "error" in result
      ? result.error === "unreadable"
        ? "Couldn’t read this file."
        : "This file format isn’t supported."
      : "No connections to import";
  const filter =
    rows.length > 8
      ? `<label class="filter">${glyph("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6")}<input type="search" aria-label="Search connections" placeholder="Search connections"></label>`
      : "";
  const list = document.createElement("section");
  list.className = "sheet flow imports catalog";
  list.setAttribute("aria-labelledby", "heading");
  list.innerHTML = `${heading("Import connections", { back: "Database type", context: "Beekeeper Studio" })}
    <div class="flowbody">${
      rows.length
        ? `${filter}<div class="bunch"></div>${notes.length ? `<p>${notes.join("<br>")}</p>` : ""}`
        : `<div class="em-hive-wrap">${vignette(downloadIcon)}
          <div class="em-center"><b>${title}</b>${notes.map((n) => `<span>${n}</span>`).join("")}</div>
          <button class="btn approve write">Add manually</button></div>`
    }</div>`;
  let saved: Directory | undefined;
  const done = list.querySelector<HTMLButtonElement>(".close")!;
  done.onclick = () => close(saved);
  const previous = list.querySelector<HTMLButtonElement>(".back")!;
  previous.onclick = () => close();
  main.replaceChildren(list);
  if (!rows.length) {
    const add = list.querySelector<HTMLButtonElement>(".btn")!;
    add.onclick = () =>
      editProfile(main, undefined, close, profiles, undefined, {
        label: "Import connections",
        go: () => {
          main.replaceChildren(list);
          add.focus();
        },
      });
    add.focus();
    return;
  }
  const added = new Map<Candidate, Profile>();
  const group = list.querySelector<HTMLElement>(".bunch")!;
  const search = list.querySelector<HTMLInputElement>("input");

  function open(row: Candidate, line: HTMLButtonElement, index: number) {
    const top = group.scrollTop;
    function back(result?: Directory) {
      main.replaceChildren(list);
      if (!result) {
        group.scrollTop = top;
        line.focus({ preventScroll: true });
        return;
      }
      profiles = result.profiles;
      if (!saved) {
        previous.remove();
        done.className = "btn approve write close";
        done.removeAttribute("aria-label");
        done.textContent = "Done";
      }
      // On first launch the permissions step belongs to the first addition.
      saved = { profiles, profileId: saved?.profileId ?? result.profileId };
      added.set(row, profiles.find((p) => p.profileId === result.profileId)!);
      paint();
      group.scrollTop = top;
      traceCheck(group.querySelector(`[data-row="${index}"]:disabled > small + svg`));
      const available = Array.from(group.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const next = available.find((b) => Number(b.dataset.row) > index) ?? available[0];
      const target = next ?? (search?.value ? search : done);
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
    editProfile(main, undefined, back, profiles, row, {
      label: "Import connections",
      go: back,
    });
  }

  function paint() {
    const choices = rows.map((row, i) => {
      const item = added.get(row);
      const { text, html } = importRow(row, profiles, item);
      const line = document.createElement("button");
      line.className = "lined";
      line.dataset.row = String(i);
      line.disabled = !!item;
      line.innerHTML = html;
      line.onclick = () => open(row, line, i);
      return { line, text: text.toLowerCase() };
    });
    function filterRows() {
      const query = search?.value.trim().toLowerCase() ?? "";
      const matches = choices.filter(({ text }) => text.includes(query));
      group.replaceChildren(...matches.map(({ line }) => line));
      if (!matches.length) group.innerHTML = '<p class="lined">No matching connections</p>';
    }
    if (search) {
      search.oninput = filterRows;
      list.onkeydown = (event) => {
        if (event.key !== "Escape" || !search.value) return;
        event.stopPropagation();
        event.preventDefault();
        search.value = "";
        filterRows();
        search.focus();
      };
    }
    filterRows();
  }
  paint();
  (search ?? group.querySelector("button")!).focus();
}
