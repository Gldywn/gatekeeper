const MINUTE = 60_000;

// Tells whether nobody has moved the mouse or typed in this window for a minute, and calls
// `begins` when that minute ends. It counts on the wall clock, because timers stop during sleep.
export function absence(begins: () => void) {
  let last = Date.now();
  let at = "";
  let watching = false;
  const away = () => Date.now() - last >= MINUTE;
  function watch() {
    if (watching) return;
    watching = true;
    setTimeout(
      () => {
        watching = false;
        if (away()) begins();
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
  for (const type of ["pointermove", "pointerdown", "wheel", "keydown"])
    window.addEventListener(type, seen, { capture: true, passive: true });
  watch();
  return away;
}
