export const delay = 160;
const minimum = 360;

export function sendKey(e: KeyboardEvent) {
  return (
    e.isTrusted &&
    e.key === "Enter" &&
    !e.shiftKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.repeat &&
    !e.isComposing &&
    e.keyCode !== 229
  );
}

// One read at a time, and one more for whatever changed during it. A failed read is left to the
// next one.
export function latest(read: () => Promise<void>) {
  let reading = false;
  let again = false;
  return async () => {
    again = true;
    if (reading) return;
    reading = true;
    while (again) {
      again = false;
      await read().catch(() => {});
    }
    reading = false;
  };
}

let listening = false;

// Reads again when the host says that something changed, never what, and when the window comes
// back. An event can get lost, so it also reads every two seconds. A window that nobody can see
// reads nothing. Returns how to stop.
export function follow(read: () => void) {
  const look = () => {
    if (!document.hidden) read();
  };
  // The window may listen to the host, never stop listening. A sheet that closes could not take
  // back a listener of its own, so they all share this one.
  if (!listening)
    void window.__TAURI__.event.listen("changed", () => window.dispatchEvent(new Event("changed")));
  listening = true;
  window.addEventListener("changed", look);
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
  const timer = setInterval(look, 2000);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("focus", look);
    window.removeEventListener("changed", look);
  };
}

// A second press can focus a control before its click, even open a select.
// Keep double clicks within a screen without retaining a discarded password form.
export function guardScreenClicks(main: HTMLElement) {
  let origin: WeakRef<Element> | undefined;
  function guard(event: MouseEvent) {
    if (event.type === "click" && event.detail === 1 && main.firstElementChild)
      origin = new WeakRef(main.firstElementChild);
    if (event.detail > 1 && origin?.deref() !== main.firstElementChild) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  main.addEventListener("mousedown", guard, true);
  main.addEventListener("click", guard, true);
  main.addEventListener("dblclick", guard, true);
}

type Aim = { control: WeakRef<Element>; gesture?: string; ready: boolean; label: boolean };

// What a press lands on and would do. A label presses the control it names.
function aim(event: Event): Aim | undefined {
  const hit = (event.target as Partial<Element>).closest?.("button,input,label");
  const control = (hit as HTMLLabelElement | undefined)?.control ?? hit;
  if (!control?.matches("button,[data-gesture]")) return;
  return {
    control: new WeakRef(control),
    gesture: (control as HTMLElement).dataset.gesture,
    ready: !control.matches(":disabled"),
    label: control !== hit,
  };
}

// A press counts only if it began on the same control, already enabled and doing the same thing.
// A double click or a held key is one press, so its repeats cannot act on what the first one
// brought up. This never waits: a new press is a new gesture.
// A control that changes what it does in place must say so in data-gesture.
export function guardPresses(page: EventTarget) {
  let key: Aim | undefined;
  let mouse: Aim | undefined;
  let down = false;
  let away = true;
  const listen = <T extends Event>(type: string, hear: (event: T) => void) =>
    page.addEventListener(type, hear as EventListener, true);
  function check(event: Event, first: Aim | undefined, now: Aim) {
    const same = first?.control.deref() === now.control.deref() && first?.gesture === now.gesture;
    if (first?.ready && same) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  // Enter clicks on each keydown and Space on keyup. Dropping the key drops its click, so a
  // click that comes from an assistive tool with no press at all still goes through.
  function type(event: KeyboardEvent) {
    // Any other key can go down during a click without being part of it.
    if (event.key !== "Enter" && event.key !== " ") return;
    const now = aim(event);
    if (event.type === "keydown" && !event.repeat) key = now;
    else if (now) check(event, key, now);
  }
  listen("keydown", type);
  listen("keyup", type);
  listen<MouseEvent>("mousedown", (event) => {
    const now = aim(event);
    down = true;
    // Stop takes Approve's place, and must answer someone who regrets at once.
    const stop = now?.control.deref()?.matches("[data-stop]");
    if (event.detail < 2 || away || stop) mouse = now;
    away = false;
  });
  // The click that brings the window back never reaches the page, yet the next one counts as a second.
  listen("blur", (event) => {
    if (event.target === page) away = true;
  });
  listen<MouseEvent>("click", (event) => {
    // Only the mouse counts its clicks.
    if (!event.isTrusted || !event.detail) return;
    const now = aim(event);
    // WebKit can skip mousedown on a disabled control.
    const first = down ? mouse : undefined;
    // A label forwards its click to its control. The same press covers both.
    down = down && !!now?.label;
    if (now) check(event, first, now);
  });
}

type Pending = {
  ticket: number;
  timer: ReturnType<typeof setTimeout>;
  inert: boolean;
  busy: string | null;
  cover?: HTMLElement;
  visible?: Promise<void>;
};

const pending = new WeakMap<HTMLElement, Pending>();

// Two regions can be loading at once. SVG fragment references are document-wide.
let nextSeal = 0;

export function seal() {
  const id = `seal-${++nextSeal}`;
  const side = `<g fill="none" stroke="#c88739" stroke-width="1.6">
    <use href="#${id}-side"/><use href="#${id}-side" transform="scale(.86)" stroke-opacity=".46"/>
    <use class="thread" href="#${id}-side" stroke="#ffe8b7" stroke-width="3" stroke-linecap="round"/>
  </g>`;
  return `<svg width="220" height="180" viewBox="-110 -90 220 180">
    <defs>
      <linearGradient id="${id}-slate" x1="0" x2=".86" y1="0" y2="1">
        <stop stop-color="#594127"/><stop offset=".58" stop-color="#271f17"/><stop offset="1" stop-color="#171614"/>
      </linearGradient>
      <path id="${id}-side" pathLength="200" d="M0 -63 L47 -45 Q51 -43 51 -39 V21 Q51 36 39 43 L0 65"/>
    </defs>
    <g class="shield">
      <path fill="url(#${id}-slate)" d="M0 -63L51 -43V21Q51 36 39 43L0 65 -39 43Q-51 36 -51 21V-43Z"/>
      ${side}<g transform="scale(-1 1)">${side}</g>
      <g transform="translate(0 1)" stroke="#1b140b" stroke-width="1.5" stroke-linejoin="round">
        <path d="M0 -26 23 -13 0 0 -23 -13Z" fill="#ffe5a0"/>
        <path d="M0 0 23 -13 23 13 0 26Z" fill="#da8e2d"/>
        <path d="M0 0 -23 -13 -23 13 0 26Z" fill="#ffc65f"/>
      </g>
    </g>
  </svg>`;
}

function begin(region: HTMLElement): Pending {
  const state: Pending = {
    ticket: 0,
    inert: region.inert,
    busy: region.ariaBusy,
    timer: setTimeout(() => {
      if (!region.isConnected) return;
      const cover = document.createElement("div");
      cover.className = "loading-cover";
      cover.setAttribute("aria-hidden", "true");
      cover.innerHTML = seal();
      region.append(cover);
      state.cover = cover;
      state.visible = new Promise((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, minimum)),
      );
    }, delay),
  };
  region.inert = true;
  region.ariaBusy = "true";
  pending.set(region, state);
  return state;
}

// Prepare offscreen. The newest request owns the single paint and any overlay already visible.
export async function revealTogether(region: HTMLElement, prepare: () => Promise<() => void>) {
  const state = pending.get(region) ?? begin(region);
  const ticket = ++state.ticket;
  let result: { paint: () => void } | { error: unknown };
  try {
    result = { paint: await prepare() };
  } catch (error) {
    result = { error };
  }
  if (state.ticket !== ticket) return false;
  clearTimeout(state.timer);
  if (state.visible) await state.visible;
  if (state.ticket !== ticket) return false;
  pending.delete(region);
  state.cover?.remove();
  region.inert = state.inert;
  region.ariaBusy = state.busy;
  if (!region.isConnected) return false;
  if ("error" in result) throw result.error;
  result.paint();
  return true;
}
