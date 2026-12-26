import { judging, type Review } from "./review";

const MINUTE = 60_000;

// Only the person can settle this request, and they can do it now.
export const needsPerson = (r: Review) =>
  !r.startedAt && !r.waiting && !judging(r)?.automatic && r.expiresAt > Date.now();

// Tells whether nobody has moved the mouse or typed in this window for a minute, and reads when
// that minute ends. It counts on the wall clock, because timers stop during sleep.
export function absence(read: () => void) {
  let last = Date.now();
  let at = "";
  let watching = false;
  let preparing = false;
  const away = () => Date.now() - last >= MINUTE;
  function watch() {
    if (watching) return;
    watching = true;
    setTimeout(
      () => {
        watching = false;
        if (away()) read();
        else watch();
      },
      last + MINUTE - Date.now(),
    );
  }
  function seen(event: Event) {
    if (event.type === "pointermove") {
      // A layout that changes under a still pointer can send a move too.
      const { screenX, screenY } = event as PointerEvent;
      const next = `${screenX} ${screenY}`;
      if (next === at) return;
      at = next;
    }
    last = Date.now();
    watch();
  }
  // A window nobody can see still prepares what the person will find on return. A reply can tell
  // of a change ten times a second, so it reads every two seconds at most.
  function prepare() {
    if (preparing || !document.hidden) return;
    preparing = true;
    setTimeout(() => {
      preparing = false;
      if (document.hidden && away()) read();
    }, 2000);
  }
  for (const type of ["pointermove", "pointerdown", "wheel", "keydown"])
    window.addEventListener(type, seen, { capture: true, passive: true });
  window.addEventListener("changed", prepare);
  watch();
  return { away, prepare };
}
