import { afterEach, expect, it, vi } from "vitest";
import { graph, layout, type Table } from "./diagram";
import type { Profile } from "./profile";
import { schemaRoute } from "./review";
import { viewer } from "./schema";

function table(i: number, targets: number[] = []): Table {
  return {
    schema: `schema.${i}`,
    table: 'order"<&>',
    columns: [
      ["unit", "uuid"],
      ["id", "int"],
      ["parent", "int"],
    ],
    primaryKey: [0, 1],
    partial: false,
    foreignKeys: targets.map((target) => ({
      target,
      pairs: [
        [2, 1],
        [0, 0],
      ],
    })),
  };
}
afterEach(() => vi.unstubAllGlobals());

it("uses the ordered pairs between qualified tables, including cycles, parallel edges and self links", () => {
  const g = graph([table(0, [1, 1]), table(1, [2]), table(2, [0, 2]), table(3)]);
  expect(g.links).toHaveLength(5);
  expect(g.path(2, 1)).toEqual([2, 1]);
  expect(g.path(0, 3)).toEqual([]);
  for (const slim of [true, false]) {
    const map = layout(g, 2, slim, []);
    for (const link of map.links)
      for (const [a, b] of link.pairs) {
        const source = map.items.find((c) => c.i === link.source)!;
        const target = map.items.find((c) => c.i === link.target)!;
        const wire = map.wire(link, a, b);
        expect(source.rows).toContain(a);
        expect(target.rows).toContain(b);
        expect(wire.y).toBe(source.y + 52 + 26 * source.rows.indexOf(a));
        expect(wire.d).toContain(` ${target.y + 52 + 26 * target.rows.indexOf(b) - 4}l`);
      }
  }
});

it("keeps a bounded neighborhood and traces beyond it without overlapping variable-height cards", () => {
  const tables = Array.from({ length: 300 }, (_, i) => table(i, i ? [0] : []));
  tables.push(table(300, [299]));
  tables[0].columns.push(...tables[1].columns);
  tables[0].foreignKeys.push({ target: 298, pairs: [[5, 1]] });
  const g = graph(tables);
  expect(g.hub).toBe(0);
  const route = g.path(1, 300);
  expect(route).toEqual([1, 0, 299, 300]);
  for (const slim of [true, false]) {
    const local = layout(g, 0, slim, [], 5);
    expect(local.items.length).toBeLessThanOrEqual(9);
    expect(local.items.some((c) => c.i === 298)).toBe(true);
    const path = layout(g, 1, slim, route);
    expect(path.items.map((t) => t.i)).toEqual(route);
    expect(path.links.filter(path.onPath)).toHaveLength(3);
    for (const map of [path, local])
      for (const a of map.items) {
        expect(a.x + a.width).toBeLessThanOrEqual(map.width);
        expect(a.y + a.height).toBeLessThanOrEqual(map.height);
        for (const b of map.items)
          if (a !== b) {
            expect(
              a.x + a.width <= b.x ||
                b.x + b.width <= a.x ||
                a.y + a.height <= b.y ||
                b.y + b.height <= a.y,
            ).toBe(true);
          }
      }
  }
});

it("only reads a direct login or the current ready route and stops on health loss", () => {
  const profile = { profileId: "p", destinationRevision: "r" } as Profile;
  const snapshot = { reviews: [], agents: [], lost: [], ready: ["p"] };
  const mode = { ...profile, mode: "read" as const, generation: "g", offer: 1 };
  const attempt = {
    id: "p",
    revision: "r",
    attempt: "a",
    hasOutput: false,
    phase: { state: "ready", number: 1, total: 1 },
  };
  const current = (route: typeof attempt) => schemaRoute(profile, { ...snapshot, routes: [route] });
  expect(schemaRoute(profile, snapshot)).toBeNull();
  expect(schemaRoute(profile, { ...snapshot, lost: [{ id: "p", seconds: null }] })).toBeUndefined();
  for (const error of [{ rejected: true }, { retry: 0 }, { destinationRevision: "stale" }])
    expect(schemaRoute(profile, { ...snapshot, modes: [{ ...mode, ...error }] })).toBeUndefined();
  expect(current(attempt)).toBe("a");
  expect(current({ ...attempt, attempt: "b" })).toBe("b");
  expect(current({ ...attempt, revision: "stale" })).toBeUndefined();
  expect(current({ ...attempt, phase: { ...attempt.phase, state: "opening" } })).toBeUndefined();
});

it("asks only for local metadata and discards late replies after changing route, profile or revision", async () => {
  const pending: ((tables: Table[]) => void)[] = [];
  const invoke = vi.fn(() => new Promise<Table[]>((resolve) => pending.push(resolve)));
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  const panel = {
    isConnected: true,
    hidden: false,
    innerHTML: "",
    classList: { remove: vi.fn() },
    replaceChildren() {
      this.innerHTML = "";
    },
  };
  const profile = { profileId: "a", editId: "e", destinationRevision: "r" } as Profile;
  const mount = (p: Profile) => viewer(panel as unknown as HTMLElement, p);
  const first = mount(profile);
  expect(invoke).not.toHaveBeenCalled();
  first.open("one");
  first.open("two");
  expect(invoke.mock.calls).toEqual(
    ["one", "two"].map((attempt) => [
      "shell",
      { action: "permissions", input: { ...profile, kind: "schema", attempt } },
    ]),
  );
  pending[1]([]);
  await vi.waitFor(() => expect(panel.innerHTML).toContain("No visible tables"));
  const current = panel.innerHTML;
  pending[0]([table(1)]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(panel.innerHTML).toBe(current);
  first.open(null);
  first.destroy();
  expect(panel.innerHTML).toBe("");
  const restored = mount(profile);
  restored.open(null);
  expect(pending).toHaveLength(4);
  pending[2]([table(2)]);
  pending[3]([]);
  await vi.waitFor(() => expect(panel.innerHTML).toContain("No visible tables"));
  restored.destroy();
  const next = mount({ ...profile, profileId: "b", destinationRevision: "r2" });
  next.open(null);
  next.hide();
  panel.hidden = true;
  pending[4]([table(3)]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(panel.innerHTML).toBe("");
  expect(invoke).toHaveBeenLastCalledWith("shell", {
    action: "permissions",
    input: {
      kind: "schema",
      profileId: "b",
      editId: "e",
      destinationRevision: "r2",
      attempt: null,
    },
  });
});
