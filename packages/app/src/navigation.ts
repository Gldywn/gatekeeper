import { historyIcon, messageIcon, schemaIcon } from "../../ui/src/icons";

import { latest } from "./readiness";

const names = ["Queue", "Ask", "Schema"];

let custom: string[] | undefined;
export let first = "Queue";

export function setFirstTab(ask: boolean, saved?: string[]) {
  first = ask ? "Ask" : "Queue";
  if (
    Array.isArray(saved) &&
    saved.length === names.length &&
    names.every((n) => saved.includes(n))
  )
    custom = saved;
  const tabs = document.querySelector(".pane-tabs");
  if (!custom && tabs) tabs.prepend(tabs.querySelector(`[aria-controls="list${first}"]`)!);
}

const save = latest(async () => {
  // A refused save leaves this window's order intact.
  await window.__TAURI__.core.invoke("shell", { action: "setTabOrder", order: custom });
});

export function navigation(enabled: boolean, tray: string) {
  const icons = [tray, messageIcon, schemaIcon, historyIcon];
  const hint = "Drag or press Shift with Left or Right Arrow to move this tab.";
  const buttons = [...names, "Audit"].map((name, i) => {
    const active = name === "Queue";
    const move =
      name === "Audit"
        ? 'aria-description="Fixed at the right"'
        : `aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight" aria-description="${hint}" title="${hint}"`;
    const label = name === "Audit" ? "Audit Trail" : name;
    return `<button type="button" class="pane-tab" role="tab" id="tab${name}" aria-selected="${active}" aria-controls="list${name}" ${move} ${active ? "" : 'tabindex="-1"'} ${enabled || active ? "" : "disabled"}>${icons[i]}<span>${label}${active ? '<span class="n" id="queueCount"></span>' : ""}</span></button>`;
  });
  return `<div class="pane-tabs" role="tablist" aria-label="Navigation">${buttons.join("")}</div><span class="sr-only" role="status" aria-atomic="true"></span>`;
}

export function bindTabs(
  bar: HTMLElement,
  select: (button: HTMLButtonElement, activate: boolean) => void,
) {
  const buttons = () => [...bar.querySelectorAll("button")];
  const fixed = bar.lastElementChild!;
  const status = bar.nextElementSibling!;
  if (custom) for (const name of custom) bar.insertBefore(bar.querySelector(`#tab${name}`)!, fixed);
  else bar.prepend(bar.querySelector(`#tab${first}`)!);

  function move(button: HTMLButtonElement, to: number) {
    const order = buttons();
    const from = order.indexOf(button);
    if (button === fixed) {
      status.textContent = "Audit Trail stays on the right.";
      return;
    }
    const name = button.id.slice(3);
    if (to < 0 || to >= names.length || to === from) {
      status.textContent = `${name} is in position ${from + 1} of ${names.length}.`;
      return;
    }
    order.splice(from, 1);
    const focused = document.activeElement === button;
    bar.insertBefore(button, order[to]);
    if (focused) button.focus({ preventScroll: true });
    custom = buttons()
      .slice(0, -1)
      .map((b) => b.id.slice(3));
    status.textContent = `${name} moved to position ${to + 1} of ${names.length}.`;
    void save();
  }

  let cancel: (() => void) | undefined;
  let suppressClick = false;
  bar.onkeydown = (e) => {
    const order = buttons();
    const i = order.indexOf(e.target as HTMLButtonElement);
    if (i < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    if (e.shiftKey && step) move(order[i], i + step);
    else
      select(
        order[
          step ? (i + step + order.length) % order.length : e.key === "Home" ? 0 : order.length - 1
        ],
        false,
      );
  };
  bar.onclick = (e) => {
    const button = (e.target as Element).closest("button");
    if (button && (!e.detail || !suppressClick)) select(button, true);
  };
  // guardPresses must see mousedown. Cancel its focus change, not the pointerdown that generates it.
  bar.onmousedown = (e) => {
    e.preventDefault();
    // After a lost release, WebKit sends the next press as a mousedown without a pointerdown.
    if (e.button === 0) suppressClick = false;
  };
  bar.onpointerdown = (down) => {
    if (!down.isPrimary || down.button !== 0) return;
    cancel?.();
    const button = (down.target as Element).closest("button");
    if (!button) return;
    const order = buttons();
    const from = order.indexOf(button);
    const rects = order.map((b) => b.getBoundingClientRect());
    const bounds = bar.getBoundingClientRect();
    const id = down.pointerId;
    const controller = new AbortController();
    const { signal } = controller;
    let to = from;
    let pressed = false;
    let released = false;
    function track(e: PointerEvent) {
      if (
        e.pointerId !== id ||
        (!suppressClick && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6)
      )
        return;
      suppressClick = true;
      if (button === fixed) return;
      const x = e.clientX;
      const valid =
        x >= bounds.left &&
        x < rects[names.length].left &&
        e.clientY >= bounds.top - 12 &&
        e.clientY <= bounds.bottom + 12;
      to = valid ? 0 : from;
      while (valid && to < names.length - 1 && x >= (rects[to].right + rects[to + 1].left) / 2)
        to++;
      const width = rects[from].width;
      const shift = width + rects[1].left - rects[0].right;
      const left = from < to ? rects[to].right - width : rects[to].left;
      order.forEach((b, i) => {
        const offset =
          i === from
            ? left - rects[from].left
            : i > from && i <= to
              ? -shift
              : i >= to && i < from
                ? shift
                : 0;
        b.style.transform = `translateX(${offset}px)`;
      });
      bar.style.setProperty("--slot", `${Math.max(1, left - bounds.left - 3)}px`);
      bar.classList.toggle("outside", !valid);
      button!.classList.add("moving");
    }
    function clear() {
      if (button!.hasPointerCapture(id)) button!.releasePointerCapture(id);
      for (const b of order) b.style.removeProperty("transform");
      bar.style.removeProperty("--slot");
      bar.classList.remove("outside");
      button!.classList.remove("moving");
    }
    function finish(commit = false) {
      controller.abort();
      cancel = undefined;
      if (!commit) suppressClick = true;
      clear();
      if (commit && to !== from) move(button!, to);
    }
    cancel = () => finish();
    button.setPointerCapture(id);
    window.addEventListener(
      "mousedown",
      (e) => {
        if (e.button !== 0) return;
        // The first belongs to this press. After a lost release, WebKit may send no pointerdown.
        if (pressed) finish();
        pressed = true;
      },
      { signal, capture: true },
    );
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId !== id) return;
        // With no button held, the release is lost, or only late. A late one can still drop.
        released ||= !e.buttons;
        if (released) clear();
        else track(e);
      },
      { signal },
    );
    window.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId === id) {
          track(e);
          finish(true);
        }
      },
      { signal },
    );
    for (const event of ["pointercancel", "lostpointercapture"])
      button.addEventListener(
        event,
        () => {
          if (!released) finish();
        },
        { signal },
      );
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("resize", cancel, { signal });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish();
        }
      },
      { signal, capture: true },
    );
  };
  return () => cancel?.();
}
