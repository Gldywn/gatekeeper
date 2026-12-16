import { escapeName } from "../../plugin/src/html";
import { pencilIcon } from "../../plugin/src/icons";
import { autoIcon } from "../../plugin/src/render/auto";

type Connection = {
  name: string;
  selected?: boolean;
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
  if (suffix && suffix.length <= 3 && !peers.some((peer) => peer.endsWith(suffix))) return suffix;
  const letters = Array.from(name);
  const different = letters.find((letter, i) =>
    peers.every((peer) => Array.from(peer)[i] !== letter),
  );
  return initial + (different ?? letters.slice(-2).join(""));
}

export function cells(rows: Connection[]) {
  const names = rows.map((row) => row.name.trim().toUpperCase());
  const used = new Set<string>();
  let next = 1;
  return rows
    .map(({ name, selected, connected, pending, write, auto }, i) => {
      let label = mark(names[i], names);
      while (!label || used.has(label)) label = String(next++);
      used.add(label);
      const mode = write
        ? `<span class="write">${pencilIcon}<span>Write</span></span>`
        : "<span>Read-only</span>";
      return `<div class="cell"${selected ? ' aria-current="true"' : ""}>
      <span class="mark" aria-hidden="true">${escapeName(label)}</span>
      ${connected ? '<span class="dot" role="img" aria-label="Connected"></span>' : ""}
      ${pending && Number.isSafeInteger(pending) && pending > 0 ? `<span class="count">${pending}</span>` : ""}
      <b id="name-${i}">${escapeName(name)}</b>
      <div class="modes">${mode}${auto ? `<span class="auto">${autoIcon}<span>Auto mode</span></span>` : ""}</div>
      <button class="plain" type="button" disabled aria-label="Edit connection" aria-describedby="name-${i}">${pencilIcon}</button>
    </div>`;
    })
    .join("");
}
