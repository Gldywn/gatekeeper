import { expect, it } from "vitest";
import { firstNew, replyRuns } from "./reply";

const pieces = (text: string) =>
  replyRuns(text).map(({ start, end, tag }) => [tag, text.slice(start, end)]);

it("preserves punctuation, spacing and literal code in agent prose", () => {
  expect(pieces("  (**Two orders**),\n\t`paid_at` and `**late**`. ")).toEqual([
    [undefined, "  ("],
    ["strong", "Two orders"],
    [undefined, "),\n\t"],
    ["code", "paid_at"],
    [undefined, " and "],
    ["code", "**late**"],
    [undefined, ". "],
  ]);
});

it("leaves unsupported, escaped, nested and incomplete markup literal", () => {
  for (const text of [
    "**missing",
    "`unfinished",
    "***three***",
    "``two``",
    "\\**escaped**",
    "** extra space **",
    "**one\ntwo**",
    "`one\rtwo`",
    "**a `field` here**",
    "```\n**literal**\n```",
    "*one* _two_ ~~three~~",
    "[open](javascript:void(0))",
    "![image](https://example.com)",
    "<button data-approve>Approve</button>",
  ])
    expect(pieces(text)).toEqual([[undefined, text]]);
  const hostile = '<img src=x onerror="alert(1)"><script>run()</script>';
  expect(pieces(`**${hostile}** \`${hostile}\``)).toEqual([
    ["strong", hostile],
    [undefined, " "],
    ["code", hostile],
  ]);
});

it("finds the first new visible word even when a chunk ends inside a delimiter", () => {
  const growth = (before: string, chunk: string) => {
    const source = before + chunk;
    const at = firstNew(source, replyRuns(source), before.length);
    return at === undefined ? undefined : source.slice(at);
  };
  expect(growth("**Nor", "th** \n")).toBe("th** \n");
  expect(growth("**North*", "*")).toBeUndefined();
  expect(growth("**North", "*")).toBe("*");
  expect(growth("**North", "**")).toBeUndefined();
  expect(growth("**North", "**\nWest")).toBe("West");
  expect(growth("**North** ", "*")).toBe("*");
  expect(growth("**North** *", "*two**")).toBe("two**");
  expect(growth("`paid_at", "`  ")).toBeUndefined();
  expect(growth("🚚 `paid_at`", "  **two**")).toBe("two**");
  expect(growth("`paid_at`", "")).toBeUndefined();
});

it("bounds the number of nodes and keeps even a long literal tail", () => {
  const huge = "*".repeat(262144);
  expect(pieces(huge)).toEqual([[undefined, huge]]);
  const long = `\`${"x".repeat(8192)}\``;
  expect(pieces(long)).toEqual([[undefined, long]]);
  const source = `${"`x` ".repeat(60000)}**unfinished`;
  const runs = replyRuns(source);
  expect(runs.length).toBeLessThan(260);
  expect(source.slice(runs.at(-1)!.start)).toMatch(/`x` \*\*unfinished$/);
  expect(runs.at(-1)!.end).toBe(source.length);
});
