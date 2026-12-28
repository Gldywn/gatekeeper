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

export function layout(g: Graph, selected: number, slim: boolean, path: number[], column?: number) {
  const { tables, neighbors, related, hub } = g;
  const tracing = path.length > 0;
  const local = slim || tables.length > 9;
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
    tracing && local ? path : local ? [root, ...connected.slice(0, 8)] : tables.map((_, i) => i);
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
  const cards = new Map(
    scope.map((i) => {
      const t = tables[i];
      let rows = t.columns.map((_, j) => j);
      if (slim && (tracing || i !== root)) {
        const fields = new Set<number>();
        for (const l of related[i]) {
          if (!(tracing ? onPath(l) : l.source === root || l.target === root)) continue;
          for (const [a, b] of l.pairs) {
            if (i === l.source) fields.add(a);
            if (i === l.target) fields.add(b);
          }
        }
        rows = rows.filter((j) => fields.has(j));
      }
      const height = 45 + 26 * (rows.length + Number(t.partial));
      return [i, { i, rows, height, width: 180, x: 0, y: 0, side: 0 }];
    }),
  );
  const items = [...cards.values()];
  type Card = (typeof items)[number];
  const center = cards.get(root)!;
  let width = 344,
    height = 0;
  if (slim) {
    let top = 6;
    function row(line: Card[]) {
      if (!line.length) return;
      line.forEach((c, j) => {
        c.side = line.length === 1 ? 0 : j ? 1 : -1;
        c.width = c.side ? 150 : tracing ? 222 : c === center ? 200 : 186;
        c.x = c.side > 0 ? 176 : c.side < 0 ? 18 : (width - c.width) / 2;
        c.y = top;
      });
      top += Math.max(...line.map((c) => c.height)) + (tracing ? 9 : 17);
    }
    if (tracing) for (const c of items) row([c]);
    else {
      const others = items.filter((c) => c !== center);
      const incoming = others.findIndex((c) =>
        tables[c.i].foreignKeys.some((k) => k.target === root),
      );
      if (incoming > 1) others.splice(1, 0, ...others.splice(incoming, 1));
      row(others.splice(0, others.length > 2 ? 2 : 1));
      row([center]);
      while (others.length) row(others.splice(0, 2));
    }
    height = top - (tracing ? 3 : 11);
  } else {
    const left: Card[] = [],
      right: Card[] = [];
    const total = (line: Card[]) => line.reduce((h, c) => h + c.height + 46, 0);
    const shorter = () => (total(left) <= total(right) ? left : right);
    for (const key of tables[root].foreignKeys) {
      const other = cards.get(key.target);
      if (other && other !== center && !other.side) {
        other.side = -1;
        left.push(other);
      }
    }
    for (const c of [...items].sort(
      (a, b) => Number(neighbors[root].has(b.i)) - Number(neighbors[root].has(a.i)),
    )) {
      if (c === center || c.side) continue;
      const side = neighbors[root].has(c.i)
        ? right
        : ([left, right].find((line) => line.some((other) => neighbors[c.i].has(other.i))) ??
          shorter());
      side.push(c);
      c.side = side === left ? -1 : 1;
    }
    const lines = [left, [center], right].filter((line) => line.length);
    height = Math.max(...lines.map(total)) - 46 + 32;
    width = 10;
    for (const line of lines) {
      let y = (height - total(line) + 46) / 2;
      for (const c of line) {
        c.x = width + 15;
        c.y = y;
        y += c.height + 46;
      }
      width += 220;
    }
  }
  const channels = new Map<number, number>();
  function wire(l: Link, a: number, b: number) {
    const start = cards.get(l.source)!,
      end = cards.get(l.target)!;
    const y = start.y + 52 + 26 * start.rows.indexOf(a),
      v = end.y + 52 + 26 * end.rows.indexOf(b);
    const same = slim || start.x === end.x;
    const other = start === center ? end : start;
    const side = same
      ? other.side ||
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
    const channel = slim ? (side > 0 ? width - 7 : 7) : x + side * (same ? 18 : 20);
    const lane = channels.get(channel) ?? 0;
    channels.set(channel, lane + 1);
    const bend = channel + ((((lane + 1) >> 1) * (lane % 2 ? 1 : -1) * 3) % (slim ? 6 : 14));
    const s = Math.sign(u - bend),
      h = Math.sign(v - y),
      r = Math.min(7, Math.abs(v - y) / 2, Math.abs(bend - x) / 2);
    const through = !slim && Math.abs(start.x - end.x) > 220;
    const route = through
      ? `H${bend}V6H${u - 20 * side}V${v}`
      : y === v && x === u
        ? `H${bend}v-11H${x + side * 9}V${v}`
        : `H${bend - side * r}Q${bend} ${y} ${bend} ${y + h * r}V${v - h * r}Q${bend} ${v} ${bend + s * r} ${v}`;
    return {
      d: `M${x} ${y}${route}H${u - 3 * s}M${u - 7 * s} ${v - 4}l${5 * s} 4 ${-5 * s} 4`,
      x,
      y,
    };
  }
  return { width, height, slim, items, links, index, onPath, wire };
}
