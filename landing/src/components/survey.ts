import type { sendAnswers } from "./waitlist";

const key = "usage-survey-done";

function finished() {
  try {
    return !!localStorage.getItem(key);
  } catch {
    // Don't keep asking someone whose browser cannot remember their choice.
    return true;
  }
}

export function mountSurvey(panel: HTMLElement, send: typeof sendAnswers) {
  const direct = location.hash === "#survey";
  if (finished()) {
    if (direct) document.getElementById("mac")?.scrollIntoView();
    return;
  }
  const toggle = panel.querySelector<HTMLButtonElement>(".summary")!;
  const close = panel.querySelector<HTMLButtonElement>(".close")!;
  const form = panel.querySelector("form")!;
  const button = form.querySelector("button")!;
  const error = form.querySelector("p")!;
  const thanks = panel.querySelector<HTMLElement>(".thanks")!;
  const label = button.textContent;
  const events = new AbortController();
  const options = { signal: events.signal };
  let manuallyFolded = false;
  let previous: HTMLElement | null = null;
  panel.addEventListener("focusin", ({ relatedTarget }) => {
    if (relatedTarget instanceof HTMLElement && !panel.contains(relatedTarget))
      previous = relatedTarget;
  });

  function hide() {
    const focused = panel.contains(document.activeElement);
    panel.hidden = true;
    events.abort();
    observer.disconnect();
    document.documentElement.style.removeProperty("--survey-space");
    if (focused && previous?.isConnected) previous.focus({ preventScroll: true });
  }
  function finish() {
    try {
      localStorage.setItem(key, "1");
    } catch {
      // The current page still stays closed if storage fills up.
    }
    form.reset();
    form.hidden = toggle.hidden = true;
  }
  function expand(open: boolean) {
    if (toggle.hidden) return;
    form.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  }
  function fold() {
    manuallyFolded = true;
    expand(false);
    toggle.focus({ preventScroll: true });
  }
  function sync() {
    if (finished()) hide();
  }
  window.addEventListener("pageshow", sync, options);
  window.addEventListener("storage", sync, options);
  close.addEventListener("click", () => {
    finish();
    hide();
  });
  toggle.addEventListener("click", () => {
    if (!form.hidden) return fold();
    manuallyFolded = false;
    expand(true);
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !form.hidden) fold();
  });

  const waitlist = document.getElementById("mac-waitlist")!;
  const privacy = document.querySelector("footer details")!;
  function keepClear() {
    if (form.hidden) return;
    const top = panel.getBoundingClientRect().top;
    for (const control of [waitlist, privacy]) {
      const box = control.getBoundingClientRect();
      if (box.bottom > top && box.top < innerHeight) {
        if (form.contains(document.activeElement)) toggle.focus({ preventScroll: true });
        expand(false);
        return;
      }
    }
  }
  const observer = new ResizeObserver(() => {
    if (panel.hidden) return;
    const space = innerHeight - panel.getBoundingClientRect().top + 12;
    document.documentElement.style.setProperty("--survey-space", `${space}px`);
  });
  observer.observe(panel);
  window.addEventListener("scroll", keepClear, options);
  window.addEventListener("resize", keepClear, options);
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!waitlist.contains(target) && !privacy.contains(target)) return;
      expand(false);
      if (target.getBoundingClientRect().bottom > panel.getBoundingClientRect().top) {
        target.scrollIntoView({ block: "center" });
      }
    },
    options,
  );
  document.addEventListener(
    "waitlist-joined",
    () => {
      if (manuallyFolded || toggle.hidden || finished()) return;
      expand(true);
      const top = panel.getBoundingClientRect().top;
      if (top < waitlist.offsetHeight + 96) expand(false);
      else if (waitlist.getBoundingClientRect().bottom > top)
        waitlist.scrollIntoView({ block: "start" });
    },
    options,
  );

  form.addEventListener("change", () => {
    error.textContent = "";
    button.disabled = !form.querySelector(":checked");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled || form.hidden || panel.hidden) return;
    if (finished()) return hide();
    const data = new FormData(form);
    const keyboard = form.querySelector(":focus-visible");
    error.textContent = "";
    button.disabled = true;
    button.textContent = "Sending…";
    for (const group of form.querySelectorAll("fieldset")) group.disabled = true;
    const result = await send(data);
    if (panel.hidden) return;
    if (result === "success") {
      if (
        keyboard &&
        (document.activeElement === document.body || form.contains(document.activeElement))
      ) {
        close.focus({ preventScroll: true });
      }
      finish();
      thanks.classList.remove("sr-only");
      thanks.querySelector("span")!.textContent = "Thanks for your answers.";
      window.setTimeout(hide, 3500);
      return;
    }
    for (const group of form.querySelectorAll("fieldset")) group.disabled = false;
    button.disabled = false;
    button.textContent = label;
    error.textContent =
      result === "limited"
        ? "Too many attempts. Try again later."
        : "Couldn’t send your answers. Try again.";
  });
  panel.hidden = false;
  expand(direct || matchMedia("(min-width: 1160px) and (min-height: 880px)").matches);
  if (!direct) keepClear();
}
