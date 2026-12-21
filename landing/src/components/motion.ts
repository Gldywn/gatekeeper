export function observeMotion() {
  if (!("IntersectionObserver" in window)) return;

  const observer = new IntersectionObserver((entries) => {
    // Only stagger siblings that arrived together. A row seen alone never waits for earlier ones.
    const order = new Map<Element, number>();
    for (const { target, isIntersecting } of entries) {
      if (target.hasAttribute("data-loop")) {
        target.toggleAttribute("data-playing", isIntersecting);
      } else if (isIntersecting) {
        const parent = target.parentElement!;
        const index = order.get(parent) ?? 0;
        order.set(parent, index + 1);
        if (index) (target as HTMLElement).style.setProperty("--order", String(index));
        target.setAttribute("data-in", "");
      } else if (target.hasAttribute("data-in")) {
        target.removeAttribute("data-in");
        observer.unobserve(target);
      }
    }
  });

  for (const el of document.querySelectorAll(
    `[data-loop], .section-head > :not(ul), .pitch > :is(h2, .lede), #demo-title,
     .works .k, .agents li, .works .more, #why-gatekeeper .row:not(.head),
     .notes li, .trail li, .reads article, #windows`,
  )) {
    observer.observe(el);
  }
}
