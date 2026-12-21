import { track } from "@vercel/analytics";

const blocks = [
  "top",
  "demo",
  "windows",
  "why-gatekeeper",
  "how-it-works",
  "where-it-fits",
  "install",
];
const repo = "https://github.com/Gldywn/gatekeeper";
const destinations = new Map<string, string>([
  [repo, "github"],
  [`${repo}#getting-started`, "getting-started"],
  [`${repo}/blob/main/LICENSE`, "license"],
  [`${repo}/blob/main/SECURITY.md`, "security"],
  ["https://www.beekeeperstudio.io/", "beekeeper"],
  ["https://docs.typesafe.ai/models", "typesafe"],
  ["https://github.com/jaredpalmer/kev", "kev"],
]);

function send(name: string, data?: Record<string, string>) {
  try {
    if (localStorage.getItem("analytics-off")) return;
    track(name, data);
  } catch {
    // Storage and analytics can both be blocked by the browser.
  }
}

function linkClicked(event: MouseEvent) {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  if (event.button !== (event.type === "auxclick" ? 1 : 0)) return;
  const link = event.target.closest("a[href]");
  const href = link?.getAttribute("href");
  if (!link || !href) return;
  const hero = link.closest("#top");
  const nav = link.closest("[data-navbar]");
  if (href === "/install" && (hero || nav)) {
    send("cta_click", { target: "install", source: hero ? "hero" : "nav" });
  } else if (href === "#windows" && link.matches(".launch")) {
    send("cta_click", { target: "windows", source: "announcement" });
  } else if (href === "#auto-mode" && hero) {
    send("cta_click", { target: "auto-mode", source: "hero" });
  } else {
    const destination = destinations.get(href);
    const source = hero
      ? "hero"
      : nav
        ? "nav"
        : link.closest("footer")
          ? "footer"
          : ["install", "how-it-works"].find((id) => link.closest(`#${id}`));
    if (source && destination) send("outbound_click", { destination, source });
  }
}

export function observeActions() {
  // Keep the form and clipboard scripts usable if a blocker rejects this module.
  document.addEventListener("install-copied", () => send("install_copy"), { once: true });
  document.addEventListener("waitlist-failed", () => send("waitlist_failed"));
  document.addEventListener("click", linkClicked, true);
  document.addEventListener("auxclick", linkClicked, true);
  const demo = document.querySelector<HTMLIFrameElement>("#demo iframe");
  demo?.addEventListener("demo-used", () => send("demo_used"), { once: true });
}

export function observeSections() {
  const bar = document.querySelector("[data-navbar]");
  const pending = new Map<Element, string>();
  for (const target of document.querySelectorAll("main > section, main > .works, #windows")) {
    const section = target.classList.contains("works")
      ? "works"
      : blocks.find((id) => id === target.id);
    if (section) pending.set(target, section);
  }
  const sections = [...pending.keys()];
  let next = location.pathname === "/" && !location.hash ? 0 : -1;
  let timer: number;

  function measure() {
    if (document.hidden) return;
    const header = bar?.getBoundingClientRect().bottom ?? 0;
    for (const [target, section] of pending) {
      const { top, bottom, height } = target.getBoundingClientRect();
      const visible = Math.min(innerHeight, bottom) - Math.max(header, top);
      if (visible <= 0 || visible < Math.min(height, 100)) continue;
      pending.delete(target);
      const ordered = sections[next] === target;
      next = ordered ? next + 1 : -1;
      send("section_seen", { section, flow: ordered ? "ordered" : "other" });
    }
  }

  // A smooth jump can spend half a second passing through a tall section.
  function watch() {
    clearTimeout(timer);
    if (!document.hidden && pending.size) timer = window.setTimeout(measure, 500);
  }
  document.addEventListener("visibilitychange", watch);
  window.addEventListener("scroll", watch, { passive: true });
  window.addEventListener("resize", watch);
  new ResizeObserver(watch).observe(document.body);
}
