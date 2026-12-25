import { afterEach, expect, it, vi } from "vitest";
import { feedback } from "./feedback";

vi.mock("./sheet", () => ({ showSheet: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it("keeps database requests apart from personal feedback until discarded or handed off", async () => {
  const invoke = vi.fn().mockResolvedValue("15.6");
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
    },
  );
  const button = (picker: boolean) =>
    ({
      isConnected: true,
      dataset: {},
      closest: () => (picker ? {} : null),
      focus: vi.fn(),
    }) as unknown as HTMLButtonElement;
  const bubble = button(false);
  const link = button(true);
  const main = { querySelector: () => bubble } as unknown as HTMLElement;
  const fields = new Map<string, HTMLInputElement>();
  const field = (selector: string) => {
    if (!fields.has(selector))
      fields.set(selector, {
        focus: vi.fn(),
        setSelectionRange: vi.fn(),
        classList: { toggle: vi.fn() },
      } as unknown as HTMLInputElement);
    return fields.get(selector)!;
  };
  const dialog = {
    querySelector: field,
    setAttribute: vi.fn(),
    close: vi.fn(),
  } as unknown as HTMLDialogElement;
  vi.stubGlobal("document", {
    body: { append: vi.fn() },
    createElement: () => dialog,
    querySelectorAll: () => [],
  });
  const drafts = feedback(main, "1.0");
  drafts.bind(main);
  const click = (node: HTMLElement) => node.onclick!(new Event("click") as PointerEvent);
  async function open(database: boolean) {
    fields.clear();
    field("[name=kind]:checked").value = database ? "Feature idea" : "Feedback";
    if (database) drafts.requestDatabase(link);
    else click(bubble);
    await vi.waitFor(() => expect(fields.get("[name=title]")?.focus).toHaveBeenCalled());
    return field("[name=title]");
  }
  const note = await open(false);
  note.value = "Keep my feedback";
  field("textarea").value = "My own text";
  click(field(".close"));

  const title = await open(true);
  const template = "Add support for [database name]";
  expect(title.value).toBe(template);
  expect(title.setSelectionRange).toHaveBeenCalledWith(template.indexOf("["), template.length);
  expect(dialog.innerHTML).toContain('value="Feature idea" checked');
  for (const value of [
    template,
    "",
    "Add support for",
    "Add support for   ",
    "Add support for []",
  ]) {
    title.value = value;
    dialog.oninput!(new Event("input"));
    expect(field(".copy").disabled && field(".btn").disabled).toBe(true);
  }
  title.value = "Add support for MySQL";
  dialog.oninput!(new Event("input"));
  expect(field(".copy").disabled || field(".btn").disabled).toBe(false);
  click(field(".close"));
  expect(link.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect((await open(true)).value).toBe(title.value);
  click(field(".discard"));
  expect((await open(true)).value).toBe(template);
  field("[name=title]").value = "Add support for DuckDB";
  dialog.oninput!(new Event("input"));
  expect(invoke.mock.calls.every(([, args]) => args.action === "systemVersion")).toBe(true);
  click(field(".btn"));
  await vi.waitFor(() => expect(link.focus).toHaveBeenCalledTimes(3));
  expect(invoke).toHaveBeenLastCalledWith("shell", {
    action: "openIssue",
    id: null,
    issue: {
      title: "Add support for DuckDB",
      body: "I’d like to use this database with Gatekeeper.",
    },
  });
  expect((await open(true)).value).toBe(template);
  click(field(".close"));
  expect((await open(false)).value).toBe(note.value);
  expect(field("textarea").value).toBe("My own text");
});
