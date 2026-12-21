export function observeMotion() {
  if (!("IntersectionObserver" in window)) return;

  const loops = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        if (!isIntersecting) target.removeAttribute("data-playing");
        else if (intersectionRatio >= 1 / 3) target.setAttribute("data-playing", "");
      }
    },
    { threshold: [0, 1 / 3] },
  );
  for (const el of document.querySelectorAll("[data-loop]")) loops.observe(el);

  const arrivals = new IntersectionObserver(
    (entries) => {
      // Only stagger siblings that arrived together.
      const order = new Map<Element, number>();
      for (const { target, isIntersecting, boundingClientRect } of entries) {
        if (
          !isIntersecting &&
          boundingClientRect.top >= innerHeight &&
          !target.hasAttribute("data-in")
        ) {
          target.setAttribute("data-in", "");
          target.setAttribute("data-wait", "");
          continue;
        }

        // The entrance moves the element down. It must not be able to cancel itself.
        arrivals.unobserve(target);
        if (!target.hasAttribute("data-wait")) continue;
        target.removeAttribute("data-wait");
        if (boundingClientRect.bottom <= 0) {
          target.removeAttribute("data-in");
          continue;
        }

        const parent = target.parentElement!;
        const index = order.get(parent) ?? 0;
        order.set(parent, index + 1);
        if (index) (target as HTMLElement).style.setProperty("--order", String(index));
      }
    },
    // Include the page above the viewport so a jump also releases skipped blocks.
    { rootMargin: "10000% 0px -12% 0px" },
  );
  for (const el of document.querySelectorAll(
    `.section-head > :not(ul), .pitch > :is(h2, .lede), #demo-title,
     .works .k, .agents li, .works .more, #why-gatekeeper .row:not(.head),
     .notes li, .trail li, .reads article, #windows`,
  )) {
    arrivals.observe(el);
  }
}
