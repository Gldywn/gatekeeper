// The rules first: they listen to the policy from the start.
import { check } from "./rules";
import "../preview/main";
import { control } from "../src/proof-control";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A screen still loading, or a control nobody could click yet, is not there.
async function find(selector: string, enabled = "*", proof = false) {
  for (let i = 0; i < 100; i++) {
    const node = proof
      ? control(selector)
      : [...document.querySelectorAll<HTMLElement>(selector)].find(
          (e) => e.checkVisibility() && e.matches(enabled) && !e.closest("[inert]"),
        );
    if (node && !document.querySelector(".loading-cover")) return node;
    await sleep(50);
  }
  throw Error(`Missing ${selector}`);
}

// The offscreen window gets neither pointer nor keyboard input.
function simulate(node: Element, state: "hover" | "focus-visible") {
  const pseudo = `:${state}`;
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && rule.selectorText.includes(pseudo))
        rule.selectorText = rule.selectorText.replaceAll(pseudo, `:is(${pseudo}, .${state})`);
      if ("cssRules" in rule) walk(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
  node.classList.add(state);
  if (state === "hover")
    for (let n = node.parentElement; n; n = n.parentElement) n.classList.add(state);
}

// Each step names an action and a selector.
async function show(steps: string[]) {
  // A click that opens nothing would leave the previous screen to pass in place of this one.
  const actions = steps.map((step) => step.split(" ")[0]);
  if (
    Math.max(actions.lastIndexOf("click"), actions.lastIndexOf("press")) >
    actions.lastIndexOf("see")
  )
    throw Error("Name what the last click opens with a see step");
  await find("main > *");
  // One refresh of the window, and the steps of the preview's own `view`.
  await sleep(1200);
  for (const step of steps) {
    const [, action, selector] = /^(click|press|hover|focus|see) (.+)$/.exec(step) ?? [];
    if (!action) throw Error(`Unknown step ${step}`);
    const node = await find(
      selector,
      action === "click" ? ":not(:disabled)" : "*",
      action === "press",
    );
    if (action === "click" || action === "press") node.click();
    if (action === "focus") simulate(node, "focus-visible");
    if (action === "hover") simulate(node, "hover");
    if (action !== "press") await sleep(300);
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
