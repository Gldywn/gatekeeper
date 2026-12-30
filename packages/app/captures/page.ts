// The rules first: they listen to the policy from the start.
import { check, keyboardFocus } from "./rules";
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
  throw Error(`Missing ${selector}. ${document.title}`);
}

// The offscreen window gets neither pointer nor keyboard input.
function enableSimulation() {
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && /:hover|:focus/.test(rule.selectorText))
        rule.selectorText = rule.selectorText
          .replaceAll(":hover", ":is(:hover, .hover)")
          .replace(
            /:focus(?:-visible|-within)?(?![-\w])/g,
            (pseudo) =>
              `:is(${pseudo}, .${pseudo === ":focus-within" ? "focus-within" : "focus-visible"})`,
          );
      if ("cssRules" in rule) walk(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
}

// Each step names an action and a selector.
async function show(steps: string[]) {
  if (steps.length === 1 && steps[0].startsWith("loading ")) {
    const target = steps[0].slice("loading ".length);
    for (let i = 0; i < 100; i++) {
      if (document.querySelector(`${target}[inert] > .loading-cover`)?.checkVisibility()) {
        enableSimulation();
        await document.fonts.ready;
        return;
      }
      await sleep(50);
    }
    throw Error(`Missing loader in ${target}`);
  }
  // A click that opens nothing would leave the previous screen to pass in place of this one.
  const actions = steps.map((step) => step.split(" ")[0]);
  const last = actions.slice(actions.lastIndexOf("see") + 1);
  if (last.some((action) => action.endsWith("click") || action === "press"))
    throw Error("Name what the last click opens with a see step");
  await find("main > *");
  // One refresh of the window, and the steps of the preview's own `view`.
  await sleep(1200);
  // Some styles arrive with the view, including the result grid.
  enableSimulation();
  for (const step of steps) {
    const [, action, selector] =
      /^(click|pointer-click|dblclick|press|scroll|hover|focus|pointer-focus|active|see|in-view) (.+)$/.exec(
        step,
      ) ?? [];
    if (!action) throw Error(`Unknown step ${step}`);
    const node = await find(
      selector,
      action.endsWith("click") ? ":not(:disabled)" : "*",
      action === "press",
    );
    if (action === "click" || action === "press") node.click();
    if (action === "pointer-click" || action === "dblclick") {
      // The first click tells guardScreenClicks which screen the gesture started on.
      const count = action === "dblclick" ? 2 : 1;
      for (let detail = 1; detail <= count; detail++) {
        if (detail === 2 && control(selector) !== node)
          throw Error(`The second press missed ${selector}`);
        const init = { bubbles: true, cancelable: true, detail };
        node.dispatchEvent(new PointerEvent("pointerdown", init));
        node.dispatchEvent(new MouseEvent("mousedown", init));
        node.dispatchEvent(new MouseEvent("click", init));
      }
      if (count === 2) node.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    }
    if (action === "in-view" && control(selector) !== node) throw Error(`Out of view: ${selector}`);
    if (action === "pointer-focus") node.dispatchEvent(new PointerEvent("pointerdown"));
    if (action === "focus" || action === "pointer-focus") keyboardFocus(node, true);
    if (action === "active" && document.activeElement !== node)
      throw Error(`Focus did not return to ${selector}`);
    if (action === "scroll") node.scrollIntoView({ block: "start" });
    if (action === "hover") {
      node.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      node.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      for (let n: Element | null = node; n; n = n.parentElement) n.classList.add("hover");
    }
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
