import { escapeName } from "../../plugin/src/html";
import { pencilIcon } from "../../plugin/src/icons";
import { autoIcon } from "../../plugin/src/render/auto";

import type { Color } from "./appearance";
import postgresql from "./assets/postgresql.svg";

export type Connection = {
  settings?: { color?: Color };
  profileId: string;
  name: string;
  connected?: boolean;
  pending?: number;
  write?: boolean;
  auto?: boolean;
};

function mark(name: string, names: string[]) {
  const [initial = ""] = Array.from(name);
  const peers = names.filter((other) => other !== name && other.startsWith(initial));
  if (peers.every((other) => other.startsWith(name))) return initial;
  const suffix = name.split(/[\s_-]+/).at(-1);
  if (
    suffix &&
    suffix.length <= 3 &&
    !names.some((peer) => peer !== name && peer.endsWith(suffix))
  ) {
    return suffix.length === 1 ? initial + suffix : suffix;
  }
  const letters = Array.from(name);
  const different = letters.find(
    (letter, i) => letter.trim() && peers.every((peer) => Array.from(peer)[i] !== letter),
  );
  return initial + (different ?? letters.slice(-2).join(""));
}

export function labeled<T extends Connection>(rows: T[]) {
  const names = rows.map((row) => row.name.trim().toUpperCase().normalize());
  const labels = names.map((name) => mark(name, names));
  const reserved = new Set(labels);
  const used = new Set<string>();
  return rows.map((row, i) => {
    let label = labels[i];
    if (used.has(label)) {
      const [initial] = names[i];
      let n = 1;
      do {
        label = initial + (n++).toString(36).toUpperCase();
      } while (reserved.has(label) || used.has(label));
    }
    used.add(label);
    return { ...row, label };
  });
}

export function cells(rows: Connection[], selected?: string) {
  return labeled(rows)
    .map(({ profileId, name, connected, pending, write, auto, settings, label }, i) => {
      const mode = write
        ? `<span class="write">${pencilIcon}<span>Write</span></span>`
        : "<span>Read-only</span>";
      return `<div class="cell" data-color="${settings?.color ?? "Graphite"}" data-profile="${escapeName(profileId)}">
      <button class="select" type="button"${selected === profileId ? ' aria-current="true"' : ""}>
      <span class="mark" aria-hidden="true">${escapeName(label)}</span>
      ${connected ? '<span class="dot" role="img" aria-label="Connected"></span>' : ""}
      ${pending && Number.isSafeInteger(pending) && pending > 0 ? `<span class="count">${pending}</span>` : ""}
      <b id="name-${i}">${escapeName(name)}</b>
      <span class="modes">${mode}${auto ? `<span class="auto">${autoIcon}<span>Auto mode</span></span>` : ""}</span>
      </button>
      <button class="plain" type="button" aria-label="Edit connection" aria-describedby="name-${i}">${pencilIcon}</button>
    </div>`;
    })
    .join("");
}

type Identity = Pick<Connection, "name" | "settings"> & { database: string; label?: string };
export function identity({ name, database, settings, label }: Identity) {
  const letters = label ?? Array.from(name.toUpperCase())[0] ?? "";
  return `<span class="destination"><span class="mini-cell" aria-hidden="true" data-color="${settings?.color ?? "Graphite"}"><svg viewBox="0 0 36 40"><path d="M15 1.8q3-1.6 6 0l11 6.1q3 1.7 3 5.2v13.8q0 3.5-3 5.2l-11 6.1q-3 1.6-6 0l-11-6.1q-3-1.7-3-5.2V13.1q0-3.5 3-5.2Z"/></svg><span>${escapeName(letters)}</span></span><span class="name-text"><b class="chip-name" title="${escapeName(name)}">${escapeName(name)}</b><span class="technical" aria-label="Database"><img alt="" src="${postgresql}"><code title="${escapeName(database)}">${escapeName(database)}</code></span></span></span>`;
}
