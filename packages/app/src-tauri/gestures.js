// Runs in a private WebKit content world. Only the DOM is shared with the window.
if (!window.bound) {
  window.bound = true;
  const enabled = (el) =>
    el &&
    !el.matches(":disabled") &&
    !el.closest("[inert]") &&
    el.getClientRects().length &&
    getComputedStyle(el).visibility === "visible" &&
    el.checkVisibility?.({ opacityProperty: true }) !== false;
  const post = (body) => window.webkit.messageHandlers.gesture.postMessage(JSON.stringify(body));
  let composing = false;
  addEventListener(
    "compositionstart",
    (e) => {
      if (e.isTrusted) composing = true;
    },
    true,
  );
  addEventListener(
    "compositionend",
    (e) => {
      if (e.isTrusted) composing = false;
    },
    true,
  );

  function ask(target, enter = false) {
    const composer = document.querySelector(".pane-detail .compose");
    const field = composer?.querySelector("textarea");
    const toggle = composer?.querySelector(".switch");
    const send = composer?.querySelector("[data-ask-send]");
    if (!enabled(target) || !enabled(toggle) || composing) return;
    const { conversationId, profileId, destinationRevision } = composer.dataset;
    const agent = composer.querySelector(".choose-agent")?.dataset.agent;
    if (!agent) return;
    if (target === toggle) {
      // The click has already toggled a checkbox. Enter has not.
      if (!composer.hasAttribute("data-new") && (enter ? !toggle.checked : toggle.checked))
        post({ action: "ask", input: { action: "share", conversationId, share: true } });
      return;
    }
    if (!enabled(field) || !enabled(send)) return;
    const enableSchema = target.matches('dialog.confirm-change[open] [data-gesture="ask-enable"]');
    const retry = target.matches("#queue [data-ask-retry]");
    if (!enableSchema && !retry && target !== (enter ? field : send)) return;
    const source = retry && document.querySelector("#queue [data-retry-source]");
    if (retry && !enabled(source)) return;
    const text = retry ? source.textContent : field.value;
    if (!text?.trim()) return;
    const input = { action: "send", conversationId, profileId, destinationRevision, agent, text };
    if (composer.hasAttribute("data-new")) input.share = toggle.checked;
    if (enableSchema) input.enableSchema = true;
    post({ action: "ask", input });
  }
  addEventListener(
    "keydown",
    (e) => {
      if (
        e.isTrusted &&
        e.key === "Enter" &&
        e.target === document.activeElement &&
        !e.repeat &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        e.target.matches(".compose textarea, .compose .switch")
      )
        ask(e.target, true);
    },
    true,
  );
  addEventListener(
    "click",
    (e) => {
      // Cancel forwarding at the label, before the page can even choose its control.
      if (!e.isTrusted && !window.proof) {
        if (e.target.closest?.("label")) e.preventDefault();
        return;
      }
      if (e.detail > 1) return;
      const el = e.target.closest("button[data-gesture],input[data-gesture]");
      if (!enabled(el)) return;
      if (el.dataset.gesture.startsWith("ask-")) {
        if (e.isTrusted) ask(el);
        return;
      }
      // Never accept a question or a sharing choice encoded by the page.
      if (!el.dataset.gesture.startsWith("{")) return;
      const body = JSON.parse(el.dataset.gesture);
      if (body.action !== "ask") post(body);
    },
    true,
  );
}
