import { afterEach, expect, it, vi } from "vitest";
import { type Entry, historyList } from "./history";
import type { Profile } from "./profile";

const profile = { profileId: "p", settings: { recentlyResolved: 2 } } as Profile;
const entry = (n: number) => ({ id: `r${n}`, sessionId: "s", decidedAt: n }) as Entry;

afterEach(() => vi.unstubAllGlobals());

// Newest first, three to a page.
function trail(selected: () => string) {
  let newest = 0;
  const reads: unknown[] = [];
  vi.stubGlobal("window", {
    __TAURI__: {
      core: {
        async invoke(_: string, { before }: { before?: { decidedAt: number } }) {
          reads.push(before?.decidedAt);
          const from = before ? before.decidedAt - 1 : newest;
          const page = [from, from - 1, from - 2].filter((n) => n > 0).map(entry);
          return { page, more: from > 3 };
        },
      },
    },
  });
  const audit = {
    hidden: true,
    isConnected: true,
    addEventListener: () => {},
  } as unknown as HTMLElement;
  const list = historyList(audit, profile, selected);
  return {
    list,
    async at(count: number) {
      newest = count;
      reads.length = 0;
      await list.refresh(new Map());
      return reads.length;
    },
  };
}

it("keeps the open request when a whole page of decisions is new", async () => {
  const { list, at } = trail(() => "r4");
  expect(await at(4)).toBe(1);
  expect(await at(12)).toBe(3);
  expect(list.find("r4")).toBeDefined();
  expect(list.find("r9")).toBeDefined();
  // Once the lists meet, a refresh reads one page again.
  expect(await at(12)).toBe(1);
});

it("reads one page when nothing is open", async () => {
  const { list, at } = trail(() => "");
  await at(4);
  expect(await at(12)).toBe(1);
  expect(list.find("r4")).toBeUndefined();
});

it("stops reading down once the open request is left", async () => {
  let selected = "r4";
  const { at } = trail(() => {
    const now = selected;
    selected = "";
    return now;
  });
  await at(4);
  selected = "r4";
  expect(await at(30)).toBe(2);
});
