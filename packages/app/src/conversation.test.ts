import { expect, it } from "vitest";
import { EXECUTION_UNKNOWN } from "../../ui/src/html";
import {
  checkFirst,
  type Draft,
  keepFirst,
  nextAgent,
  openDraft,
  sentDraft,
  startConversation,
} from "./conversation";
import { sendKey } from "./readiness";
import { outside, repeatable } from "./thread";

it("offers Try again only for reads with a known outcome", () => {
  const entry = { verdict: "read", state: "approved", error: null } as const;
  expect(repeatable(entry)).toBe(true);
  expect(repeatable({ ...entry, state: "failed", error: "Missing column" })).toBe(true);
  expect(repeatable()).toBe(false);
  expect(repeatable({ ...entry, verdict: "write" })).toBe(false);
  expect(repeatable({ ...entry, state: "rejected" })).toBe(false);
  expect(repeatable({ ...entry, state: "failed", error: EXECUTION_UNKNOWN })).toBe(false);
});

it("restores a draft after editing an earlier question, without losing new input in flight", () => {
  const draft: Draft = { text: "Edited", original: "Which orders?" };
  sentDraft(draft, "Before the edit");
  expect(draft).toEqual({ text: "Edited", original: "Which orders?" });
  sentDraft(draft, "Edited");
  expect(draft).toEqual({ text: "Which orders?" });
});

it("returns to Ask home only after clearing the unsent first question", () => {
  const key = "profile/billing";
  const draft: Draft = {
    text: "Which invoices are late?",
    thread: true,
    prompt: true,
    share: false,
  };
  const drafts = new Map([[key, draft]]);
  expect(openDraft(drafts, key)).toMatchObject({ thread: true, prompt: true, share: false });
  draft.text = "";
  expect(openDraft(drafts, key)).toEqual({ text: "", share: false });
});

it("keeps New conversation separate while the first answer is pending", async () => {
  const drafts = new Map<string, Draft>();
  const fresh = "profile/billing";
  const first = openDraft(drafts, fresh);
  const question = "Which invoices are overdue?";
  first.text = question;
  first.sending = true;
  let release!: (id: string) => void;
  const response = new Promise<string>((resolve) => {
    release = resolve;
  });
  const pending = response.then((id) => {
    sentDraft(first, question);
    startConversation(drafts, fresh, id, first);
    first.sending = false;
  });
  const second = openDraft(drafts, fresh);
  expect(second.text).toBe("");
  second.text = "Which invoices were paid today?";
  release("overdue");
  await pending;
  expect(openDraft(drafts, fresh, "overdue").text).toBe("");
  expect(openDraft(drafts, fresh).text).toBe("Which invoices were paid today?");
  expect(openDraft(drafts, "profile/analytics").text).toBe("");
});

it.each(["", "Second question"])(
  "restores a refused first question after a draft containing %j",
  async (text) => {
    const drafts = new Map<string, Draft>();
    const fresh = "profile/billing";
    const first = openDraft(drafts, fresh);
    const question = "Which invoices are overdue?";
    Object.assign(first, { text: question, agent: "claude", share: true, sending: true });
    let release!: () => void;
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = response.then(() => {
      first.sending = false;
      keepFirst(drafts, fresh, "first", first, question, false);
    });
    const second = openDraft(drafts, fresh);
    Object.assign(second, { text, agent: "codex-cli", share: false });
    release();
    await pending;
    expect(openDraft(drafts, "profile/analytics").text).toBe("");
    if (text) {
      expect(openDraft(drafts, fresh)).toMatchObject({ text, agent: "codex-cli", share: false });
      sentDraft(second, text);
      startConversation(drafts, fresh, "paid", second);
      expect(openDraft(drafts, fresh, "paid").text).toBe("");
    }
    const restored = openDraft(drafts, fresh);
    expect(restored.unconfirmed).toBeUndefined();
    expect(restored).toMatchObject({
      text: question,
      agent: "claude",
      share: !!text,
    });
  },
);

it.each([true, false])("waits for a fresh list after losing a first reply, stored %s", (stored) => {
  const drafts = new Map<string, Draft>();
  const fresh = "profile/billing";
  const first = { text: "Which invoices are overdue?", share: false };
  const old = checkFirst(drafts, fresh);
  keepFirst(drafts, fresh, "first", first, first.text, true);
  old([]);
  checkFirst(drafts, "profile/analytics")([]);
  expect(openDraft(drafts, fresh).text).toBe("");
  checkFirst(drafts, fresh)(stored ? [{ id: "first" }] : [{ id: "other" }]);
  const restored = openDraft(drafts, fresh);
  expect(restored.text).toBe(stored ? "" : first.text);
  expect(restored.unconfirmed).toBe(stored ? undefined : "first");
});

it.each(["edit", "suggestion", "refused retry"])("keeps an uncertain draft after %s", (prior) => {
  const drafts = new Map<string, Draft>();
  const fresh = "profile/billing";
  const sent = openDraft(drafts, fresh);
  sent.text = prior === "suggestion" ? "Edited" : "Original";
  keepFirst(drafts, fresh, "first", sent, "Original", true);
  sent.text = "Edited";
  if (prior === "refused retry") {
    keepFirst(drafts, fresh, "first", sent, sent.text, false);
    expect(sent.unconfirmed).toBeUndefined();
  }
  sent.sending = true;
  openDraft(drafts, fresh);
  sent.sending = false;
  keepFirst(drafts, fresh, "first", sent, sent.text, true);
  checkFirst(drafts, fresh)([{ id: "first" }]);
  expect(openDraft(drafts, fresh)).toMatchObject({ text: "Edited", unconfirmed: "first" });
  const typed = { text: "Unrelated" };
  keepFirst(drafts, fresh, "second", typed, "Suggested question", true);
  checkFirst(drafts, fresh)([{ id: "second" }]);
  sent.text = "";
  expect(openDraft(drafts, fresh).text).toBe("Unrelated");
});

it("only submits a single Enter outside composition", () => {
  const enter = { key: "Enter", isTrusted: true } as KeyboardEvent;
  expect(sendKey(enter)).toBe(true);
  for (const override of [
    { isTrusted: false },
    { keyCode: 229 },
    { isComposing: true },
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { repeat: true },
  ])
    expect(sendKey({ ...enter, ...override } as KeyboardEvent)).toBe(false);
});

it("points to a pending card outside the visible conversation, including in the last reply", () => {
  const box = (top: number) =>
    ({ getBoundingClientRect: () => ({ top, bottom: top + 100 }) }) as HTMLElement;
  const pane = { top: 100, bottom: 300 };
  const first = box(0),
    last = box(300);
  expect(outside(pane, [first, box(110), last])).toEqual({
    section: first,
    below: false,
    count: 3,
  });
  expect(outside(pane, [last])).toEqual({ section: last, below: true, count: 1 });
  expect(outside(pane, [box(130)])).toBeUndefined();
});

it("gives a new conversation the last agent chosen, and never one that is not there", () => {
  const both = { "codex-cli": "found", claude: "signedOut" };
  const one = { "codex-cli": "notFound", claude: "found" };
  const latest = [
    { agent: "codex-cli", current: false },
    { agent: "claude", current: true },
  ];
  expect(nextAgent(both, "codex-cli", latest)).toBe("codex-cli");
  expect(nextAgent(both, undefined, latest)).toBe("claude");
  expect(nextAgent(both, undefined, [])).toBe("codex-cli");
  expect(nextAgent(one, undefined, [])).toBe("claude");
  expect(nextAgent(one, "codex-cli", [])).toBe("claude");
  // The host has not looked yet, or found none.
  expect(nextAgent({}, undefined, latest)).toBeUndefined();
  expect(nextAgent({ "codex-cli": "notFound", claude: "notFound" }, "claude", [])).toBeUndefined();
});
