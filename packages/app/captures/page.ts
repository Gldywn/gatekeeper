// The rules first: they listen to the policy from the start.
import { check } from "./rules";
import "../preview/main";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A screen still loading, or a control nobody could click yet, is not there.
async function find(selector: string, enabled = "*") {
  for (let i = 0; i < 100; i++) {
    const node = [...document.querySelectorAll<HTMLElement>(selector)].find(
      (e) => e.checkVisibility() && e.matches(enabled) && !e.closest("[inert]"),
    );
    if (node && !document.querySelector(".loading-cover")) return node;
    await sleep(50);
  }
  throw Error(`Missing ${selector}`);
}

// No pointer reaches a window that nobody sees, so the hover rules also answer to a class.
function hover(node: Element) {
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && rule.selectorText.includes(":hover"))
        rule.selectorText = rule.selectorText.replaceAll(":hover", ":is(:hover, .hovered)");
      if ("cssRules" in rule) walk(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
  for (let n: Element | null = node; n; n = n.parentElement) n.classList.add("hovered");
}

// Each step reads "click <selector>", "hover <selector>" or "see <selector>".
async function show(steps: string[]) {
  // A click that opens nothing would leave the previous screen to pass in place of this one.
  const actions = steps.map((step) => step.split(" ")[0]);
  if (actions.lastIndexOf("click") > actions.lastIndexOf("see"))
    throw Error("Name what the last click opens with a see step");
  await find("main > *");
  // One refresh of the window, and the steps of the preview's own `view`.
  await sleep(1200);
  for (const step of steps) {
    const [, action, selector] = /^(click|hover|see) (.+)$/.exec(step) ?? [];
    if (!action) throw Error(`Unknown step ${step}`);
    const node = await find(selector, action === "click" ? ":not(:disabled)" : "*");
    if (action === "click") node.click();
    if (action === "hover") hover(node);
    await sleep(300);
  }
  await document.fonts.ready;
  for (const animation of document.getAnimations())
    if (animation.effect?.getComputedTiming().endTime !== Number.POSITIVE_INFINITY)
      animation.finish();
  await sleep(100);
  await find("body");
}

declare global {
  interface Window {
    capture: { show: typeof show; check: typeof check };
  }
}
window.capture = { show, check };
