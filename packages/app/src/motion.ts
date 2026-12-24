import type { Review } from "./review";

// A repeated render of the same view is not a step in the navigation history.
type Page = { key: string; tab: number };

export function direction(path: Page[], next: Page) {
  const index = path.findIndex((page) => page.key === next.key);
  const current = path.at(-1);
  if (!current) {
    path.push(next);
    return;
  }
  if (current.key === next.key) return;
  if (current.tab >= 0 && next.tab >= 0) {
    path[path.length - 1] = next;
    return next.tab > current.tab ? "tab-right" : "tab-left";
  }
  if (index >= 0) {
    path.length = index + 1;
    return "back";
  }
  path.push(next);
  return "deeper";
}

export function observePages(dialog: HTMLDialogElement) {
  const path: Page[] = [];
  const observer = new MutationObserver(() => {
    const page = dialog.querySelector<HTMLElement>(":scope > .flow");
    // Decision model mounts the header before its tabs.
    if (!page || page.childElementCount < 2) return;
    const tabs = [...page.querySelectorAll(".tabs > button")];
    const tab = tabs.findIndex((t) => t.getAttribute("aria-pressed") === "true");
    const step = direction(path, { key: tab < 0 ? page.className : `tab-${tab}`, tab });
    // Back can restore a previously detached subtree.
    delete page.dataset.step;
    if (step && canSignal(page)) page.dataset.step = step;
  });
  observer.observe(dialog, { childList: true });
  dialog.addEventListener("close", () => observer.disconnect(), { once: true });
}

export function trackVisibility() {
  const body = document.body;
  const sync = () => {
    body.toggleAttribute("data-hidden", document.hidden);
    if (document.hidden)
      for (const effect of document.getAnimations())
        if (effect.effect?.getComputedTiming().endTime !== Infinity) effect.finish();
  };
  document.addEventListener("visibilitychange", sync);
  sync();

  const clear = (event: AnimationEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (event.animationName === "lean" || event.animationName === "comb")
      target.closest(".flow")?.removeAttribute("data-step");
    const source = target.closest("[data-lit]");
    if (source?.getAttribute("data-lit") === event.animationName)
      source.removeAttribute("data-lit");
  };
  body.addEventListener("animationend", clear);
  body.addEventListener("animationcancel", clear);
}

export function canSignal(target: Element) {
  if (
    !target.isConnected ||
    document.hidden ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return false;
  const front = document.querySelectorAll("dialog[open]");
  return !front.length || front[front.length - 1].contains(target);
}

export function signal(target: Element | null, name: string) {
  if (target && canSignal(target) && target.getClientRects().length)
    target.setAttribute("data-lit", name);
}

// A filter would briefly reparent fixed controls on the dashboard.
export function liftShade() {
  if (document.querySelector("main > .gk")) signal(document.body, "shade");
}

type RequestState = Pick<Review, "id" | "startedAt" | "waiting" | "hold" | "decision" | "judging">;

export function arrivals(before: RequestState[], rows: RequestState[]) {
  const known = new Set(before.map((r) => r.id));
  return rows.filter(
    (r) => !known.has(r.id) && !r.startedAt && !r.waiting && !r.hold && !r.decision && !r.judging,
  );
}

export function signalQueue(list: Element, before: Review[], rows: Review[]) {
  if (!rows.length) {
    if (before.length) signal(list.querySelector(".em-hive-wrap:not(.compact)"), "rest");
    return;
  }
  const added = arrivals(before, rows);
  if (!added.length) return;
  const selector =
    added.length > 1 ? ".ix-group.hot .n" : `[data-row="${CSS.escape(added[0].id)}"]`;
  signal(list.querySelector(selector), "ring");
}

export function signalChoice(list: Element, event: MouseEvent) {
  const chosen = list.querySelector<HTMLElement>('.pend[aria-current="true"]');
  if (!chosen) return;
  if (event.detail) {
    chosen.style.setProperty("--x", `${event.clientX - chosen.getBoundingClientRect().left}px`);
    signal(chosen, "pool");
  } else signal(chosen, "settle-tint");
}

export function traceCheck(target: Element | null) {
  const path = target?.querySelector("path");
  if (!path || !canSignal(path)) return;
  const track = path.cloneNode() as SVGPathElement;
  track.classList.add("check-track");
  path.before(track);
  const clear = () => track.remove();
  path.addEventListener("animationend", clear, { once: true });
  path.addEventListener("animationcancel", clear, { once: true });
}
