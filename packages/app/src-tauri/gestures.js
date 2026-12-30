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
    if (target.dataset.gesture === "ask-result") {
      const { requestId } = target.dataset;
      if (
        requestId &&
        !composer.hasAttribute("data-new") &&
        target.matches("dialog.conversation-menu[open] [data-share-one]")
      )
        post({
          action: "ask",
          input: {
            action: "shareResult",
            conversationId,
            profileId,
            destinationRevision,
            requestId,
          },
        });
      return;
    }
    if (target === toggle) {
      // The click has already toggled a checkbox. Enter has not.
      if (!composer.hasAttribute("data-new") && (enter ? !toggle.checked : toggle.checked))
        post({ action: "ask", input: { action: "share", conversationId, share: true } });
      return;
    }
    if (!enabled(field) || !enabled(send)) return;
    const enableSchema = target.matches('dialog.confirm-change[open] [data-gesture="ask-enable"]');
    const retry = target.matches('#queue [data-ask-retry][data-gesture="ask-retry"]');
    const resend = target.matches('#queue [data-ask-retry][data-gesture="ask-resend"]');
    const suggested = target.matches('#queue button[data-gesture="ask-suggest"]');
    if (!enableSchema && !retry && !resend && !suggested && target !== (enter ? field : send))
      return;
    const source = retry && document.querySelector("#queue [data-retry-source]");
    if (retry && !enabled(source)) return;
    const text = suggested ? target.textContent : retry ? source.textContent : field.value;
    if (!text?.trim()) return;
    if (!composer.dataset.window) return;
    const access = JSON.parse(composer.dataset.window);
    if (access.needs) return;
    const input = {
      action: "send",
      conversationId,
      profileId,
      destinationRevision,
      agent,
      text,
      window: access,
    };
    if (composer.hasAttribute("data-new")) input.share = toggle.checked;
    if (enableSchema) input.enableSchema = true;
    post({ action: "ask", input });
  }
  function review(el, field) {
    if (!enabled(el) || !el.dataset.gesture?.startsWith("{")) return;
    const body = JSON.parse(el.dataset.gesture);
    if (body.action === "ask" || "reason" in body) return;
    if (body.action === "review" && body.decision === "reject") {
      const input = el.closest(".deny-field")?.querySelector("[data-deny-input]");
      if (field && field !== input) return;
      if (input) {
        if (composing || !enabled(input) || !input.value.trim()) return;
        body.reason = input.value.trim();
      }
    } else if (field) return;
    post(body);
  }
  // WebKit can forward an activation inside a scripted dispatch, even if the
  // original event cannot be cancelled. Ignore the whole dispatch.
  let scripted = false;
  function guard(e) {
    if (!e.isTrusted && !window.proof) {
      scripted = true;
      queueMicrotask(() => {
        scripted = false;
      });
    }
    return scripted;
  }
  addEventListener("keyup", guard, true);
  addEventListener("keypress", guard, true);
  addEventListener(
    "keydown",
    (e) => {
      if (
        !guard(e) &&
        e.isTrusted &&
        e.key === "Enter" &&
        e.target === document.activeElement &&
        !e.repeat &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey
      ) {
        if (e.target.matches(".compose textarea, .compose .switch")) ask(e.target, true);
        else if (e.target.matches('#details input[type="search"]')) {
          const choices = document.querySelectorAll("#details .db-line");
          if (choices.length === 1) review(choices[0]);
        } else if (e.target.matches("[data-deny-input]"))
          review(e.target.closest(".deny-field")?.querySelector("[data-deny]"), e.target);
      }
    },
    true,
  );
  addEventListener(
    "click",
    (e) => {
      if (guard(e) || e.detail > 1) return;
      const el = e.target.closest("button[data-gesture],input[data-gesture]");
      if (!enabled(el)) return;
      if (el.dataset.gesture.startsWith("ask-")) {
        if (e.isTrusted) ask(el);
        return;
      }
      review(el);
    },
    true,
  );
}
