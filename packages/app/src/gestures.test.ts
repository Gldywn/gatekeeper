import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

// Run the same listeners as the private content world, with the events supplied by the test.
async function windowEvents() {
  const posted: unknown[] = [];
  const listeners: Record<string, (event: object) => void> = {};
  const control = (gesture: string) => ({
    dataset: { gesture },
    disabled: false,
    hidden: false,
    checked: false,
    value: "",
    closest(selector: string) {
      return selector.startsWith("button") && gesture ? this : null;
    },
    matches(selector: string) {
      return selector === ":disabled" ? this.disabled : selector.startsWith(".compose");
    },
    getClientRects() {
      return this.hidden ? [] : [1];
    },
  });
  const send = control("ask-send"),
    field = control(""),
    toggle = control("ask-share");
  field.value = " How many?\n";
  const ids = { conversationId: "a", profileId: "p", destinationRevision: "v" };
  const composer = {
    dataset: ids,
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
  const dom = { activeElement: field, querySelector: () => composer };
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
  return { emit, send, field, toggle, dom, composer, posted, ids };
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
  emit("keydown", toggle);
  toggle.checked = true;
  emit("click", toggle);
  const expected = { action: "ask", input: { action: "share", conversationId: "a", share: true } };
  expect(posted).toEqual([expected, expected]);
});

it("cancels a scripted click on a label before the browser forwards it", async () => {
  const { emit, toggle, posted } = await windowEvents();
  const preventDefault = vi.fn();
  toggle.closest = () => toggle;
  emit("click", toggle, { isTrusted: false, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(posted).toEqual([]);
});
