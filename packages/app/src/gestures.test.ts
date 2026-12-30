import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

// Run the same listeners as the private content world, with the events supplied by the test.
async function windowEvents() {
  const posted: unknown[] = [];
  const listeners: Record<string, (event: object) => void> = {};
  const notes = new Map<object, { querySelector(selector: string): object }>();
  const control = (gesture: string) => ({
    dataset: { gesture, requestId: "" },
    disabled: false,
    hidden: false,
    checked: false,
    value: "",
    textContent: "",
    closest(selector: string) {
      if (selector === ".deny-field") return notes.get(this);
      return selector.startsWith("button") && gesture ? this : null;
    },
    matches(selector: string) {
      if (selector === ":disabled") return this.disabled;
      if (selector.startsWith("dialog.conversation-menu")) return gesture === "ask-result";
      if (selector.startsWith("dialog.")) return gesture === "ask-enable";
      if (selector.startsWith("#queue")) return selector.includes(`[data-gesture="${gesture}"]`);
      if (selector === "[data-deny-input]") return notes.has(this);
      return selector.startsWith(".compose") && !notes.has(this);
    },
    getClientRects() {
      return this.hidden ? [] : [1];
    },
  });
  const send = control("ask-send"),
    field = control(""),
    source = control(""),
    toggle = control("ask-share");
  field.value = " How many?\n";
  const ids = { conversationId: "a", profileId: "p", destinationRevision: "v" };
  const access = { editId: "e", activation: "a", attempt: null, intent: null, needs: null };
  const composer = {
    dataset: { ...ids, window: JSON.stringify(access) },
    first: true,
    hasAttribute() {
      return this.first;
    },
    querySelector(selector: string) {
      return selector === "textarea"
        ? field
        : selector === ".switch"
          ? toggle
          : selector === ".choose-agent"
            ? { dataset: { agent: "codex-cli" } }
            : send;
    },
  };
  const dom = {
    activeElement: field,
    querySelector: (selector: string) =>
      selector === "#queue [data-retry-source]" ? source : composer,
  };
  vi.stubGlobal("document", dom);
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  vi.stubGlobal("window", {
    webkit: {
      messageHandlers: {
        gesture: { postMessage: (body: string) => posted.push(JSON.parse(body)) },
      },
    },
  });
  vi.stubGlobal("addEventListener", (type: string, listener: (event: object) => void) => {
    listeners[type] = listener;
  });
  const scripts = import.meta.glob("../src-tauri/gestures.js");
  await scripts["../src-tauri/gestures.js"]();
  const emit = (type: string, target: typeof field, extra = {}) =>
    listeners[type]({ target, key: "Enter", isTrusted: true, ...extra });
  function note(reference: string) {
    const input = control("");
    const body = { action: "review", decision: "reject", reference };
    const button = control(JSON.stringify(body));
    const group = { querySelector: (s: string) => (s === "[data-deny]" ? button : input) };
    notes.set(input, group);
    notes.set(button, group);
    return { input, button, body };
  }
  return {
    emit,
    send,
    field,
    toggle,
    dom,
    composer,
    posted,
    ids: { ...ids, window: access },
    control,
    source,
    note,
  };
}

it("binds click and Enter to the live question, agent and first sharing choice", async () => {
  const { emit, send, field, composer, posted, ids } = await windowEvents();
  const expected = {
    action: "ask",
    input: { ...ids, action: "send", text: field.value, agent: "codex-cli", share: false },
  };
  emit("click", send);
  emit("keydown", field);
  expect(posted).toEqual([expected, expected]);
  composer.first = false;
  field.value = "another";
  emit("keydown", field);
  expect(posted[2]).toEqual({
    action: "ask",
    input: { ...ids, action: "send", text: "another", agent: "codex-cli" },
  });
});

it("keeps disconnected drafts out of the native send gesture", async () => {
  const { emit, send, field, composer, posted, ids } = await windowEvents();
  for (const needs of ["connect", "opening", "edit"]) {
    composer.dataset.window = JSON.stringify({ ...ids.window, needs });
    emit("keydown", field);
    emit("click", send);
  }
  expect(posted).toEqual([]);
});

it("ignores composition, shortcuts, repeats, disabled controls and scripted actions", async () => {
  const { emit, send, field, toggle, composer, posted } = await windowEvents();
  for (const key of ["shiftKey", "altKey", "ctrlKey", "metaKey", "isComposing", "repeat"])
    emit("keydown", field, { [key]: true });
  emit("keydown", field, { keyCode: 229 });
  emit("compositionstart", field);
  emit("keydown", field);
  emit("click", send);
  emit("compositionend", field);
  send.disabled = true;
  emit("keydown", field);
  send.disabled = false;
  send.hidden = true;
  emit("click", send);
  send.hidden = false;
  emit("click", send, { isTrusted: false });
  emit("keydown", field, { isTrusted: false });
  composer.first = false;
  toggle.checked = true;
  emit("click", toggle, { isTrusted: false });
  send.dataset.gesture = JSON.stringify({ action: "ask", input: { action: "send" } });
  emit("click", send);
  send.dataset.gesture = JSON.stringify({ action: "review", decision: "approve" });
  emit("click", send, { isTrusted: false });
  expect(posted).toEqual([]);
});

it("only authorizes enabling sharing on this conversation, by click or Enter", async () => {
  const { emit, toggle, dom, composer, posted } = await windowEvents();
  dom.activeElement = toggle;
  emit("keydown", toggle);
  composer.first = false;
  emit("click", toggle);
  emit("keydown", toggle, { isTrusted: false });
  expect(posted).toEqual([]);
  await Promise.resolve();
  emit("keydown", toggle);
  toggle.checked = true;
  emit("click", toggle);
  const expected = { action: "ask", input: { action: "share", conversationId: "a", share: true } };
  expect(posted).toEqual([expected, expected]);
});

it("binds a trusted menu activation to one result of the open conversation", async () => {
  const { emit, control, composer, posted, ids } = await windowEvents();
  const button = control("ask-result");
  button.dataset.requestId = "second";
  emit("click", button);
  composer.first = false;
  emit("click", button, { isTrusted: false });
  await Promise.resolve();
  emit("click", button, { detail: 2 });
  emit("click", button, { detail: 0 });
  expect(posted).toEqual([
    {
      action: "ask",
      input: { ...ids, window: undefined, action: "shareResult", requestId: "second" },
    },
  ]);
});

it("ignores activations forwarded during scripted dispatch even when not cancelable", async () => {
  const { emit, toggle, posted, composer, control, send } = await windowEvents();
  const approve = control(JSON.stringify({ action: "review", decision: "approve" }));
  composer.first = false;
  toggle.checked = true;
  for (const type of ["click", "keydown", "keypress", "keyup"]) {
    emit(type, toggle, { isTrusted: false, cancelable: false });
    for (const target of [toggle, send, approve]) emit("click", target);
    await Promise.resolve();
  }
  expect(posted).toEqual([]);
  emit("click", approve);
  expect(posted).toHaveLength(1);
});

it("only enables schema from the dialog and retries the visible question, never a draft", async () => {
  const { emit, field, source, composer, control, posted, ids } = await windowEvents();
  emit("click", control("ask-enable"));
  composer.first = false;
  source.textContent = "Which ones?";
  emit("click", control("ask-retry"));
  source.hidden = true;
  emit("click", control("ask-retry"));
  emit("click", control(JSON.stringify({ action: "ask" })));
  const input = { ...ids, action: "send", agent: "codex-cli" };
  expect(posted).toEqual([
    { action: "ask", input: { ...input, text: field.value, enableSchema: true, share: false } },
    { action: "ask", input: { ...input, text: source.textContent } },
  ]);
});

it("retries a refused Send from the live field with the same checks as Send", async () => {
  const { emit, field, source, composer, control, posted, ids, send } = await windowEvents();
  const resend = control("ask-resend");
  source.textContent = "Earlier question";
  emit("click", resend, { isTrusted: false });
  await Promise.resolve();
  emit("compositionstart", field);
  emit("click", resend);
  emit("compositionend", field);
  send.disabled = true;
  emit("click", resend);
  send.disabled = false;
  emit("click", resend);
  composer.first = false;
  field.value = "Different question";
  emit("click", resend);
  const input = { ...ids, action: "send", agent: "codex-cli" };
  expect(posted).toEqual([
    { action: "ask", input: { ...input, text: " How many?\n", share: false } },
    { action: "ask", input: { ...input, text: field.value } },
  ]);
});

it("binds a suggestion to the visible button, never the draft or a scripted click", async () => {
  const { emit, control, composer, posted, ids, send } = await windowEvents();
  const button = control("ask-suggest");
  button.textContent = "Which orders are late?";
  emit("click", button, { isTrusted: false });
  await Promise.resolve();
  button.hidden = true;
  emit("click", button);
  button.hidden = false;
  send.disabled = true;
  emit("click", button);
  send.disabled = false;
  emit("click", button);
  composer.first = false;
  button.textContent = "Which orders are those?";
  emit("click", button);
  const input = { ...ids, action: "send", agent: "codex-cli" };
  expect(posted).toEqual([
    { action: "ask", input: { ...input, text: "Which orders are late?", share: false } },
    { action: "ask", input: { ...input, text: button.textContent } },
  ]);
});

it("binds a change request to the note beside its own button on click and Enter", async () => {
  const { emit, dom, note, posted } = await windowEvents();
  const one = note("a"),
    two = note("b");
  one.input.value = "  Count only  ";
  two.input.value = "Skip refunds";
  emit("click", one.button);
  dom.activeElement = two.input;
  emit("keydown", two.input);
  emit("keydown", two.input, { isComposing: true });
  emit("keydown", two.input, { keyCode: 229 });
  emit("compositionstart", two.input);
  emit("click", two.button);
  emit("compositionend", two.input);
  two.button.dataset.gesture = JSON.stringify({ ...two.body, reason: "Other" });
  emit("click", two.button);
  expect(posted).toEqual([
    { ...one.body, reason: "Count only" },
    { ...two.body, reason: "Skip refunds" },
  ]);
});
