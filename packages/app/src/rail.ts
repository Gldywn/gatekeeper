import { escapeName } from "../../ui/src/html";
import { pencilIcon, trashIcon } from "../../ui/src/icons";
import { autoIcon } from "../../ui/src/render/auto";
import {
  connectionColor,
  connectionLock,
  connectionName,
  connectionTitle,
  description,
} from "../../ui/src/render/connection";

export type Connection = {
  profileId: string;
  name: string;
  readOnly?: boolean;
  tag?: { name: string; color: string } | null;
  connected?: boolean;
  pending?: number;
  mode?: import("@gatekeeper/shared").AccessMode;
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

export function connectionContext(profile: Identity) {
  const name = escapeName(description(profile));
  const database = escapeName(profile.database);
  return `<span class="connection-token" role="img" aria-label="${name}, ${database}" tabindex="0">${identity(profile)}</span>`;
}

export function labeled<T extends Connection>(rows: T[]) {
  const names = rows.map((row) =>
    (row.name + (row.tag?.name ?? "")).trim().toUpperCase().normalize(),
  );
  const labels = names.map((name) => mark(name, names));
  const reserved = new Set(labels);
  const used = new Set<string>();
  const twins = new Map<string, string>();
  return rows.map((row, i) => {
    const key = JSON.stringify([row.name, row.tag?.name]);
    const twin = twins.get(key);
    if (
      twin &&
      rows.some(
        (other) =>
          other.name === row.name &&
          other.tag?.name === row.tag?.name &&
          other.readOnly !== row.readOnly,
      )
    )
      return { ...row, label: twin };
    let label = labels[i];
    if (used.has(label)) {
      const [initial] = names[i];
      let n = 1;
      do {
        label = initial + (n++).toString(36).toUpperCase();
      } while (reserved.has(label) || used.has(label));
    }
    used.add(label);
    twins.set(key, label);
    return { ...row, label };
  });
}

export function cells(rows: Connection[], selected?: string) {
  return labeled(rows)
    .map((row, i) => {
      const { profileId, connected, pending, mode: active, auto, label, tag, readOnly } = row;
      const spoken = escapeName(description(row));
      const mode =
        active === "destructive"
          ? `<span class="write severe">${trashIcon}<span>Destructive</span></span>`
          : active === "write"
            ? `<span class="write">${pencilIcon}<span>Write</span></span>`
            : "<span>Read</span>";
      return `<div class="cell" data-color="${escapeName(connectionColor(row))}" data-profile="${escapeName(profileId)}">
      <button class="select" type="button"${selected === profileId ? ' aria-current="true"' : ""}>
      <span class="mark" aria-hidden="true"><gk-initials>${escapeName(label)}</gk-initials></span>
      ${connected ? '<span class="dot" role="img" aria-label="Connected"></span>' : ""}
      ${pending && Number.isSafeInteger(pending) && pending > 0 ? `<span class="count">${pending}</span>` : ""}
      <b id="name-${i}"${tag ? ' class="ct-pair"' : ""}${tag || readOnly ? ` aria-label="${spoken}"` : ""}>${connectionTitle(row)}</b>
      <span class="modes">${mode}${auto ? `<span class="auto">${autoIcon}<span>Auto mode</span></span>` : ""}</span>
      ${readOnly ? connectionLock() : ""}</button>
      <button class="plain" type="button" aria-label="Edit connection" aria-describedby="name-${i}">${pencilIcon}</button>
    </div>`;
    })
    .join("");
}

type Identity = Pick<Connection, "name" | "readOnly" | "tag"> & {
  database: string;
  label?: string;
};
export function identity(profile: Identity) {
  return connectionName(profile, profile.database);
}
