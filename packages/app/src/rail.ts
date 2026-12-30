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
import { latest } from "./readiness";

export type Connection = {
  profileId: string;
  railPosition?: number;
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
  const shortcut =
    rows.length > 1
      ? ' title="Shift + ↑ or ↓ to move" aria-keyshortcuts="Shift+ArrowUp Shift+ArrowDown" aria-description="Hold Shift and press Up or Down to move this connection."'
      : "";
  // Resolve colliding initials in the same order as the connection header.
  return labeled(rows)
    .sort((a, b) => (a.railPosition ?? Infinity) - (b.railPosition ?? Infinity))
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
      <button class="select" type="button"${shortcut}${selected === profileId ? ' aria-current="true"' : ""}>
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

export function currentConnection<T extends Connection>(profiles: T[], selected?: string | null) {
  return profiles.find((p) => p.profileId === selected) ?? profiles[0];
}

export function rememberConnection(current?: string) {
  const save = latest(async () => {
    await window.__TAURI__.core.invoke("shell", {
      action: "setLastConnection",
      profileId: current,
    });
  });
  return (profileId: string) => {
    if (profileId === current) return;
    current = profileId;
    void save();
  };
}

export function moved(ids: string[], id: string, gap: number) {
  const from = ids.indexOf(id);
  const to = gap > from ? gap - 1 : gap;
  if (from < 0 || from === to || to < 0 || to >= ids.length) return;
  const order = ids.slice();
  order.splice(from, 1);
  order.splice(to, 0, id);
  return order;
}

export function rail(
  list: HTMLElement,
  profiles: Connection[],
  links: () => string,
  failed: () => void,
) {
  const row = (id: string) => list.querySelector<HTMLElement>(`[data-profile="${CSS.escape(id)}"]`);
  const ids = () => Array.from(list.children, (node) => (node as HTMLElement).dataset.profile!);
  let html = "";
  let saving = false;
  let dragged = false;
  let cue: (() => void) | undefined;

  function draw() {
    const next = links();
    if (html === next) return;
    const focus = document.activeElement;
    const button = focus && list.contains(focus) ? focus : null;
    const id = button?.closest<HTMLElement>(".cell")?.dataset.profile;
    html = next;
    list.innerHTML = next;
    if (id)
      row(id)
        ?.querySelector<HTMLElement>(button?.matches(".plain") ? ".plain" : ".select")
        ?.focus({ preventScroll: true });
    cue?.();
  }

  async function move(id: string, gap: number, keyboard = false) {
    const profileIds = moved(ids(), id, gap);
    if (!profileIds || saving || !list.isConnected) return;
    saving = true;
    try {
      await window.__TAURI__.core.invoke("shell", { action: "orderConnections", profileIds });
    } catch {
      if (list.isConnected) failed();
      return;
    } finally {
      saving = false;
    }
    const positions = new Map(profileIds.map((id, i) => [id, i]));
    for (const profile of profiles) profile.railPosition = positions.get(profile.profileId);
    if (!list.isConnected) return;
    draw();
    if (keyboard) row(id)?.scrollIntoView({ block: "nearest" });
    const profile = profiles.find((p) => p.profileId === id)!;
    list.parentElement!.querySelector('[role="status"]')!.textContent =
      `${description(profile)}, ${profile.railPosition! + 1} of ${profileIds.length}`;
  }

  list.onkeydown = (event) => {
    if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing)
      return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (!(event.target instanceof Element) || !event.target.matches(".select")) return;
    event.preventDefault();
    const id = event.target.closest<HTMLElement>(".cell")!.dataset.profile!;
    if (!event.repeat && !cue)
      void move(id, ids().indexOf(id) + (event.key === "ArrowUp" ? -1 : 2), true);
  };
  // A release back on the pressed button is still a valid click to guardPresses.
  list.addEventListener(
    "click",
    (event) => {
      if (dragged && event.detail) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  // After a lost release, WebKit sends the next press as a mousedown without a pointerdown.
  list.addEventListener(
    "mousedown",
    (event) => {
      if (event.button === 0) dragged = false;
    },
    true,
  );
  list.onpointerdown = (down) => {
    if (!down.isPrimary || down.button !== 0) return;
    if (down.ctrlKey || profiles.length < 2 || !(down.target instanceof Element)) return;
    const id = down.target.closest(".select")?.closest<HTMLElement>(".cell")?.dataset.profile;
    if (!id) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let pointer = down;
    let pressed = false;
    let released = false;
    let frame = 0;
    function gap({ left, right, top, bottom } = list.getBoundingClientRect()) {
      const { clientX: x, clientY: y } = pointer;
      if (x < left || x >= right || y < top || y >= bottom) return -1;
      const height = (list.firstElementChild as HTMLElement).offsetHeight;
      return Math.max(
        0,
        Math.min(list.children.length, Math.round((list.scrollTop + y - top) / height)),
      );
    }
    function paint() {
      cancelAnimationFrame(frame);
      if (!list.isConnected) return cancel();
      const bounds = list.getBoundingClientRect();
      const at = gap(bounds);
      list.querySelector("[data-insert]")?.removeAttribute("data-insert");
      row(id!)?.classList.add("moving");
      if (at < 0) return;
      const target = list.children[at] ?? list.lastElementChild!;
      target.setAttribute("data-insert", at === list.children.length ? "after" : "before");
      const { top, bottom } = bounds;
      const step = pointer.clientY < top + 24 ? -6 : pointer.clientY > bottom - 24 ? 6 : 0;
      if (
        step &&
        (step < 0 ? list.scrollTop > 0 : list.scrollTop + list.clientHeight < list.scrollHeight)
      )
        frame = requestAnimationFrame(() => {
          list.scrollTop += step;
        });
    }
    function clear() {
      if (list.hasPointerCapture(down.pointerId)) list.releasePointerCapture(down.pointerId);
      cancelAnimationFrame(frame);
      list.querySelector(".moving")?.classList.remove("moving");
      list.querySelector("[data-insert]")?.removeAttribute("data-insert");
      cue = undefined;
    }
    function cancel() {
      controller.abort();
      clear();
      dragged = true;
    }
    window.addEventListener(
      "mousedown",
      (event) => {
        // The first belongs to this press. After a lost release, WebKit may send no pointerdown.
        if (released || (pressed && event.button === 0)) cancel();
        pressed = true;
      },
      { ...options, capture: true },
    );
    window.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== down.pointerId) return;
        // With no button held, the release is lost, or only late. A late one can still drop.
        released ||= !event.buttons;
        if (released) return clear();
        if (!dragged && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 6)
          return;
        // Capture on the list only after mousedown. A badge refresh can replace the button.
        if (!dragged && event.isTrusted && list.isConnected) list.setPointerCapture(down.pointerId);
        pointer = event;
        dragged = true;
        cue = paint;
        paint();
      },
      options,
    );
    window.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== down.pointerId) return;
        if (!dragged) return controller.abort();
        pointer = event;
        const at = gap();
        cancel();
        void move(id, at);
      },
      options,
    );
    list.addEventListener("scroll", () => cue?.(), options);
    list.addEventListener(
      "lostpointercapture",
      () => {
        if (!released) cancel();
      },
      options,
    );
    window.addEventListener("pointercancel", cancel, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      },
      { ...options, capture: true },
    );
  };
  return draw;
}

type Identity = Pick<Connection, "name" | "readOnly" | "tag"> & {
  database: string;
  label?: string;
};
export function identity(profile: Identity) {
  return connectionName(profile, profile.database);
}
