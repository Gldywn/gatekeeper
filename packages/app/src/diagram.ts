export type Table = {
  schema: string;
  table: string;
  columns: [name: string, type: string | null][];
  partial: boolean;
  primaryKey: number[];
  foreignKeys: { target: number; pairs: [number, number][] }[];
};
export type Link = Table["foreignKeys"][number] & { source: number };
export function graph(tables: Table[]) {
  const links: Link[] = [];
  const related = tables.map(() => new Set<Link>());
  const neighbors = tables.map(() => new Set<number>());
  tables.forEach((t, source) => {
    for (const key of t.foreignKeys) {
      const link = { ...key, source };
      links.push(link);
      related[source].add(link);
      related[key.target].add(link);
      neighbors[source].add(key.target);
      neighbors[key.target].add(source);
    }
  });
  const hub = neighbors.reduce((best, n, i) => (n.size > neighbors[best].size ? i : best), 0);
  function path(start: number, end: number) {
    const from = new Map([[start, -1]]);
    const queue = [start];
    for (const i of queue) {
      if (i === end) {
        const route = [];
        for (let j = i; j !== -1; j = from.get(j)!) route.push(j);
        return route.reverse();
      }
      for (const next of neighbors[i])
        if (!from.has(next)) {
          from.set(next, i);
          queue.push(next);
        }
    }
    return [];
  }
  return { tables, links, related, neighbors, hub, path };
}
export type Graph = ReturnType<typeof graph>;

export function layout(
  g: Graph,
  selected: number,
  slim: boolean,
  path: number[],
  column?: number,
  schema?: { ids: number[]; columns: number; width: number; open: Set<number> },
) {
  const { tables, neighbors, related, hub } = g;
  const tracing = path.length > 0;
  const local = slim || tables.length > 9;
  if (schema) slim = false;
  if (tracing && local) slim = true;
  const root = local ? selected : hub;
  const targets = tables[root].foreignKeys.map((k) => k.target);
  const connected = [...new Set([...targets, ...neighbors[root]])].filter((i) => i !== root);
  if (local && column !== undefined) {
    const peers = new Set<number>();
    for (const l of related[root])
      for (const [a, b] of l.pairs) {
        if (l.source === root && a === column) peers.add(l.target);
        if (l.target === root && b === column) peers.add(l.source);
      }
    connected.sort((a, b) => Number(peers.has(b)) - Number(peers.has(a)));
  }
  // A column selection still reaches every endpoint through the inspector.
  const scope =
    schema?.ids ??
    (tracing && local ? path : local ? [root, ...connected.slice(0, 8)] : tables.map((_, i) => i));
  const index = new Map(path.map((i, n) => [i, n]));
  const onPath = (link: Link) =>
    index.has(link.source) &&
    index.has(link.target) &&
    Math.abs(index.get(link.source)! - index.get(link.target)!) === 1;
  const ids = new Set(scope);
  const links = scope.flatMap((i) =>
    [...related[i]].filter(
      (l) =>
        l.source === i &&
        ids.has(l.target) &&
        (!slim || (tracing ? onPath(l) : l.source === root || l.target === root)),
    ),
  );
  const drawn = new Set(links);
  const compact = !!schema && schema.width < 555;
  const title = compact ? 30 : 34,
    rowHeight = compact ? 20 : 26;
  const gutter = !schema ? 40 : compact ? 20 : 42;
  const pitch = schema
    ? Math.max(
        compact ? 162 : 204,
        Math.min(248, Math.floor((schema.width - (compact ? 26 : 18)) / schema.columns)),
      )
    : 220;
  const cards = new Map(
    scope.map((i) => {
      const t = tables[i];
      let rows = schema && !schema.open.has(i) ? [] : t.columns.map((_, j) => j);
      if (!schema && (slim || (local && scope.length > 4)) && (tracing || i !== root)) {
        const fields = new Set<number>();
        for (const l of related[i]) {
          if (!drawn.has(l)) continue;
          for (const [a, b] of l.pairs) {
            if (i === l.source) fields.add(a);
            if (i === l.target) fields.add(b);
          }
        }
        rows = rows.filter((j) => fields.has(j));
      }
      const height = schema
        ? title + (rows.length ? 8 + rowHeight * rows.length : 0)
        : 45 + 26 * (rows.length + Number(t.partial));
      return [i, { i, rows, height, width: 180, x: 0, y: 0, side: 0, bottom: 0 }];
    }),
  );
  const items = [...cards.values()];
  const groups: { ids: number[]; x: number; y: number; width: number; height: number }[] = [];
  type Card = (typeof items)[number];
  const center = cards.get(root)!;
  let width = 344,
    height = 0;
  if (schema) {
    // Only edges within the selected schema join two groups.
    const adjacent = new Map(
      scope.map((i) => [i, [...neighbors[i]].filter((j) => ids.has(j) && i !== j)]),
    );
    const components: number[][] = [],
      single: number[] = [];
    const unseen = new Set(scope);
    for (const i of [...scope].sort(
      (a, b) =>
        adjacent.get(b)!.length - adjacent.get(a)!.length ||
        tables[b].foreignKeys.length - tables[a].foreignKeys.length,
    )) {
      if (!unseen.delete(i)) continue;
      const group = [i];
      for (const j of group) for (const k of adjacent.get(j)!) if (unseen.delete(k)) group.push(k);
      if (group.length > 1) components.push(group);
      else single.push(i);
    }
    const { columns } = schema;
    const inset = compact ? 17 : 24;
    const space = compact ? 8 : 16;
    const rowGap = compact ? 10 : 24;
    const edge = 2 * inset - gutter;
    const bound = columns * pitch + edge;
    let left = 0,
      top = 4;
    width = 0;
    for (const group of [...components.sort((a, b) => b.length - a.length), single]) {
      if (!group.length) continue;
      const alone = group === single;
      const cols = Math.min(
        columns,
        alone || group.length <= columns ? group.length : Math.ceil(Math.sqrt(group.length / 1.4)),
      );
      const span = cols * pitch + edge;
      if (left && (left + span > bound || alone)) {
        left = 0;
        top = height + space;
      }
      const rows = Math.ceil(group.length / cols);
      const slots = group.map((_, n) => n);
      const centerFirst = !alone && rows === 2 && group.length === cols + 1;
      if (!alone && !centerFirst && (rows === 1 || adjacent.get(group[0])!.length > 2)) {
        const distance = (n: number) =>
          Math.abs(Math.floor(n / cols) - Math.floor(rows / 2)) +
          Math.abs((n % cols) - Math.floor((cols - 1) / 2));
        slots.sort((a, b) => distance(a) - distance(b));
      }
      const bands = Array.from({ length: rows }, () => [] as Card[]);
      group.forEach((i, n) => {
        const c = cards.get(i)!;
        const slot = slots[n] + (centerFirst ? cols - 1 : 0);
        const row = Math.floor(slot / cols);
        const col = slot % cols;
        c.width = pitch - gutter;
        c.x = 6 + left + inset + (centerFirst && !row ? (cols - 1) / 2 : col) * pitch;
        c.side = centerFirst && !row ? 0 : col < cols / 2 ? -1 : 1;
        bands[row].push(c);
      });
      let y = top + (alone ? 0 : 44);
      for (const band of bands) {
        const bottom = y + Math.max(...band.map((c) => c.height));
        for (const c of band) {
          c.y = y;
          c.bottom = bottom;
        }
        y = bottom + rowGap;
      }
      const end = y - rowGap + (alone ? 0 : compact ? 8 : 20);
      if (!alone) groups.push({ ids: group, x: 6 + left, y: top, width: span, height: end - top });
      width = Math.max(width, left + span + 12);
      height = Math.max(height, end);
      left += span + space;
    }
    height += 4;
  } else if (slim) {
    const gap = tracing ? 9 : 6;
    let top = tracing ? 6 : 4;
    function row(line: Card[]) {
      if (!line.length) return;
      line.forEach((c, j) => {
        c.side = line.length === 1 ? 0 : j ? 1 : -1;
        c.width = c.side ? 150 : tracing ? 222 : c === center ? 200 : 186;
        c.x = c.side > 0 ? 176 : c.side < 0 ? 18 : (width - c.width) / 2;
        c.y = top;
      });
      top += Math.max(...line.map((c) => c.height)) + gap;
    }
    if (tracing) for (const c of items) row([c]);
    else {
      const others = items.filter((c) => c !== center);
      const incoming = others.findIndex((c) =>
        tables[c.i].foreignKeys.some((k) => k.target === root),
      );
      if (incoming > 1) others.splice(1, 0, ...others.splice(incoming, 1));
      const before = others.splice(0, Math.ceil(others.length / 4) * (others.length > 2 ? 2 : 1));
      while (before.length) row(before.splice(0, 2));
      row([center]);
      while (others.length) row(others.splice(0, 2));
    }
    height = top - gap + (tracing ? 6 : 4);
  } else {
    const left: Card[] = [],
      right: Card[] = [];
    const gap = 24;
    const total = (line: Card[]) => line.reduce((h, c) => h + c.height + gap, 0);
    const shorter = () => (total(left) <= total(right) ? left : right);
    for (const key of tables[root].foreignKeys) {
      const other = cards.get(key.target);
      if (
        other &&
        other !== center &&
        !other.side &&
        left.length < Math.ceil((items.length - 1) / 2)
      ) {
        other.side = -1;
        left.push(other);
      }
    }
    for (const c of [...items].sort(
      (a, b) => Number(neighbors[root].has(b.i)) - Number(neighbors[root].has(a.i)),
    )) {
      if (c === center || c.side) continue;
      const side = neighbors[root].has(c.i)
        ? total(right) <= total(left)
          ? right
          : left
        : ([left, right].find((line) => line.some((other) => neighbors[c.i].has(other.i))) ??
          shorter());
      side.push(c);
      c.side = side === left ? -1 : 1;
    }
    const lines = [left, [center], right].filter((line) => line.length);
    height = Math.max(...lines.map(total)) - gap + 32;
    width = 10;
    for (const line of lines) {
      let y = (height - total(line) + gap) / 2;
      for (const c of line) {
        c.x = width + 15;
        c.y = y;
        y += c.height + gap;
      }
      width += 220;
    }
  }
  const channels = new Map<number, number>();
  function wire(l: Link, a: number, b: number) {
    const start = cards.get(l.source)!,
      end = cards.get(l.target)!;
    const port = (c: Card, j: number) =>
      c.y +
      (schema && !c.rows.length
        ? title / 2
        : title + (schema ? 4 : 5) + rowHeight * (0.5 + c.rows.indexOf(j)));
    const y = port(start, a),
      v = port(end, b);
    const offset = Math.abs(start.x - end.x);
    const across = !!schema && offset > pitch && start.y === end.y;
    const same = slim || offset < pitch;
    const other = start === center ? end : start;
    const side = across
      ? Math.sign(start.x - end.x)
      : same
        ? schema
          ? start.side || end.side || 1
          : other.side ||
            (tracing
              ? Math.min(index.get(start.i)!, index.get(end.i)!) % 2
                ? -1
                : 1
              : l.source === root
                ? -1
                : 1)
        : Math.sign(end.x - start.x);
    const x = start.x + (side > 0 ? start.width : 0),
      u = end.x + ((same ? side : -side) > 0 ? end.width : 0);
    const edge = same && schema ? (side > 0 ? Math.max(x, u) : Math.min(x, u)) : x;
    const channel = slim
      ? side > 0
        ? width - 7
        : 7
      : edge + side * (same || across ? (!schema ? 18 : compact ? 9 : 12) : gutter / 2);
    const lane = channels.get(channel) ?? 0;
    channels.set(channel, lane + 1);
    const bend =
      channel + ((((lane + 1) >> 1) * (lane % 2 ? 1 : -1) * 3) % (slim || schema ? 6 : 14));
    const s = across ? side : Math.sign(u - bend),
      h = Math.sign(v - y),
      r = Math.min(7, Math.abs(v - y) / 2, Math.abs(bend - x) / 2);
    const through = !slim && offset > pitch;
    const route = through
      ? `H${bend}V${schema ? start.bottom + (compact ? 5 : 10) : 6}H${u - (schema ? 12 : 20) * side}V${v}`
      : y === v && x === u
        ? `H${bend}v-11H${x + side * 9}V${v}`
        : `H${bend - side * r}Q${bend} ${y} ${bend} ${y + h * r}V${v - h * r}Q${bend} ${v} ${bend + s * r} ${v}`;
    return {
      d: `M${x} ${y}${route}H${u - 3 * s}M${u - 7 * s} ${v - 4}l${5 * s} 4 ${-5 * s} 4`,
      x,
      y,
    };
  }
  return { width, height, slim, items, links, index, onPath, wire, groups, compact };
}
