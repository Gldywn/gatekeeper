import { afterEach, expect, it, vi } from "vitest";
import { graph, layout, type Table } from "./diagram";
import { updateWindowAccess } from "./modes";
import type { Profile } from "./profile";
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

it("keeps large neighborhoods readable and retains both ends of each displayed key", () => {
  const rows = Array.from({ length: 10 }, (_, i) => table(i, i ? [0] : []));
  rows[1].foreignKeys.push({ target: 2, pairs: [[1, 2]] });
  const map = layout(graph(rows), 0, false, []);
  expect(map.items).toHaveLength(9);
  expect(map.height).toBeLessThan(550);
  const cells = new Map(map.items.map((c) => [c.i, c.rows]));
  expect(cells.get(0)).toEqual([0, 1, 2]);
  for (const { source, target, pairs } of map.links)
    for (const [a, b] of pairs) {
      expect(cells.get(source)).toContain(a);
      expect(cells.get(target)).toContain(b);
    }
});

it("packs every table once and only connects tables through the chosen schema", () => {
  const tables = [table(0, [1, 2]), table(1, [0]), table(2), table(3, [3])];
  const sizes = [2, 3, 5, 7, 11, 48, 96];
  for (const size of sizes) {
    const first = tables.length;
    for (let i = 0; i < size; i++) tables.push(table(first + i, [first + ((i + 1) % size)]));
  }
  while (tables.length <= 256) tables.push(table(tables.length));
  const ids = tables.slice(1).map((t, i) => {
    t.schema = "shop";
    t.table = `inventory_reconciliation_history_${i}`;
    return i + 1;
  });
  tables[2].partial = true;
  for (let i = 0; i < 32; i++) tables[5].columns.push(...tables[1].columns);
  const g = graph(tables);
  for (const columns of [2, 3, 4, 13]) {
    const open = new Set(ids.filter((i) => i % 2));
    const build = () =>
      layout(g, 0, true, [], undefined, { ids, columns, width: columns * 220, open });
    const map = build();
    expect(map.items).toEqual(build().items);
    expect(map.items.map((c) => c.i).sort((a, b) => a - b)).toEqual(ids);
    expect(map.groups).toHaveLength(sizes.length);
    expect(map.links).toEqual(g.links.filter((l) => l.source && l.target));
    for (const card of map.items)
      expect(card.rows).toHaveLength(open.has(card.i) ? tables[card.i].columns.length : 0);
    for (const boxes of [map.items, map.groups]) {
      for (const [i, box] of boxes.entries()) {
        expect(box.x + box.width).toBeLessThanOrEqual(map.width);
        expect(box.y + box.height).toBeLessThanOrEqual(map.height);
        expect(
          boxes
            .slice(i + 1)
            .some(
              (b) =>
                b.x < box.x + box.width &&
                b.x + b.width > box.x &&
                b.y < box.y + box.height &&
                b.y + b.height > box.y,
            ),
        ).toBe(false);
      }
    }
  }
});

it("routes each part of a key to its visible column or the folded title", () => {
  const g = graph([table(0, [1]), table(1), table(2)]);
  const ids = [0, 1, 2];
  for (const width of [350, 850]) {
    const compact = width < 555;
    const title = compact ? 30 : 34;
    const row = compact ? 20 : 26;
    for (const show of [[], [0], [1], ids]) {
      const open = new Set(show);
      const map = layout(g, 2, false, [], undefined, { ids, columns: 2, width, open });
      const endpoint = (i: number, j: number) =>
        map.items.find((card) => card.i === i)!.y +
        (open.has(i) ? title + 4 + row * (j + 0.5) : title / 2);
      const [link] = map.links;
      for (const [a, b] of link.pairs) {
        const wire = map.wire(link, a, b);
        expect(wire.y).toBe(endpoint(0, a));
        expect(wire.d).toContain(` ${endpoint(1, b) - 4}l`);
      }
    }
  }
});

const windowAccess = { editId: "e", activation: "a", attempt: null, intent: null, needs: null };
it("updates the catalog only for the current edit, activation and destination", () => {
  const profile = {
    profileId: "p",
    destinationRevision: "r",
    activation: "a",
    editId: "e",
  } as Profile;
  const mode = {
    ...profile,
    mode: "read" as const,
    generation: "g",
    offer: 1,
    window: windowAccess,
  };
  updateWindowAccess(profile, [mode]);
  expect(profile.window).toBe(windowAccess);
  for (const other of [{ editId: "old" }, { activation: "old" }]) {
    updateWindowAccess(profile, [{ ...mode, window: { ...windowAccess, ...other } }]);
    expect(profile.window).toBe(windowAccess);
  }
  updateWindowAccess(profile, [{ ...mode, window: { ...windowAccess, needs: "connect" } }]);
  expect(profile.window?.needs).toBe("connect");
  updateWindowAccess(profile, [{ ...mode, destinationRevision: "old" }]);
  expect(profile.window).toBeUndefined();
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
  profile.window = { ...windowAccess, attempt: "one" };
  first.open();
  profile.window = { ...windowAccess, attempt: "two" };
  first.open();
  expect(invoke.mock.calls).toEqual(
    ["one", "two"].map((attempt) => [
      "shell",
      {
        action: "permissions",
        input: {
          profileId: "a",
          destinationRevision: "r",
          kind: "schema",
          window: { ...windowAccess, attempt },
        },
      },
    ]),
  );
  pending[1]([]);
  await vi.waitFor(() => expect(panel.innerHTML).toContain("No visible tables"));
  const current = panel.innerHTML;
  pending[0]([table(1)]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(panel.innerHTML).toBe(current);
  profile.window = windowAccess;
  first.open();
  first.destroy();
  expect(panel.innerHTML).toBe("");
  const restored = mount(profile);
  restored.open();
  expect(pending).toHaveLength(4);
  pending[2]([table(2)]);
  pending[3]([]);
  await vi.waitFor(() => expect(panel.innerHTML).toContain("No visible tables"));
  restored.destroy();
  const next = mount({ ...profile, profileId: "b", destinationRevision: "r2" });
  next.open();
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
      destinationRevision: "r2",
      window: windowAccess,
    },
  });
});
