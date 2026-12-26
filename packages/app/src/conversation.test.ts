import { expect, it } from "vitest";
import { type Draft, sendKey, sentDraft } from "./conversation";
import { outside } from "./thread";

it("restores a draft after editing an earlier question, without losing new input in flight", () => {
  const draft: Draft = { text: "Edited", original: "Which orders?" };
  sentDraft(draft, "Before the edit");
  expect(draft).toEqual({ text: "Edited", original: "Which orders?" });
  sentDraft(draft, "Edited");
  expect(draft).toEqual({ text: "Which orders?" });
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
