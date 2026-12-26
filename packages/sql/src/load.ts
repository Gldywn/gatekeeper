import { engineFor } from "./engine";
import {
  type Block,
  kw,
  type Line,
  type Lock,
  PREVIEW_LIMIT,
  type Ref,
  type Rel,
  type Segment,
  type Source,
  type Write,
} from "./load-plan";

// The proposal is never planned before approval: the PostgreSQL planner evaluates
// IMMUTABLE and STABLE functions, and EXPLAIN takes the statement's locks.

export type { Line, Rel, Segment } from "./load-plan";

// What the host learned about one relation. null always means unknown, never empty.
export interface RelFacts {
  rows: number | null;
  kind?: "view" | "foreign";
  rls: boolean | null;
  // Every column that appears in any index, at any position.
  indexed: Set<string> | null;
  // The first column of each index, the one an ORDER BY or min/max can read in order.
  leading: Set<string> | null;
  // The columns of each unique index and of the primary key: a join matching all of one
  // reads one row per outer row.
  unique: string[][] | null;
  columns: string[] | null;
}

export type Facts = Map<string, RelFacts>;

export interface LoadResult {
  lines: Line[];
  estimates: { table: string; ref: string; rows: number }[];
  heavy: boolean;
}

export const LARGE_ROWS = 1_000_000;

export const relKey = (r: Rel): string => `${r.schema ?? ""}\u0000${r.table}`;
// How the SQL and the tables matrix write a relation: qualified only when the SQL qualifies it.
export const refOf = (r: Rel): string => (r.schema ? `${r.schema}.${r.table}` : r.table);
const code = (value: string): Segment => ({ code: value });

export interface LoadPlan {
  // Only a real PostgreSQL connection has its sizes and locks.
  databaseType: string;
  blocks: Block[];
  writes: Write[];
  locks: Lock[];
  hints: string[];
  relations: Rel[];
  // Inner blocks the enclosing query filters or limits: judged as unknown, never as a full read.
  dependent: Set<Block>;
}

// "outer" is a correlated reference to an enclosing query; "unresolved" means the owner
// cannot be proven, which must never read as "unfiltered".
function bind(block: Block, ref: Ref, facts: Facts | null): number | "outer" | "unresolved" {
  if (ref.table !== null) {
    const index = block.sources.findIndex((s) => s.alias === ref.table);
    return index < 0 ? "outer" : index;
  }
  if (block.sources.length === 1) return 0;
  if (!facts) return "unresolved";
  const owners: number[] = [];
  for (const [i, s] of block.sources.entries()) {
    const columns = s.rel ? facts.get(relKey(s.rel))?.columns : null;
    if (!columns) return "unresolved";
    if (columns.includes(ref.column)) owners.push(i);
  }
  return owners.length === 1 ? owners[0] : "unresolved";
}

interface Usage {
  // Restricted by a condition on this source alone. A join condition filters neither side.
  filtered: boolean[];
  columns: Set<string>[];
  ambiguous: boolean;
  // Groups of sources no comparison links, each listed by member index.
  groups: number[][];
}

function usage(block: Block, facts: Facts | null): Usage {
  const n = block.sources.length;
  const filtered = new Array<boolean>(n).fill(false);
  const columns = Array.from({ length: n }, () => new Set<string>());
  let ambiguous = false;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i];
    return i;
  };
  const link = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  // USING compares the new item with the side it joins, the source just before it, on the
  // columns it names, as the equivalent ON would.
  for (const [i, s] of block.sources.entries()) {
    if (s.reads !== undefined)
      for (let j = 0; j < i; j++)
        if (s.reads === null || s.reads.includes(block.sources[j].alias)) link(i, j);
    if (s.joinedBy !== "using") continue;
    link(i, i - 1);
    for (const column of s.using ?? []) for (const side of [i, i - 1]) columns[side].add(column);
  }
  for (const part of block.conditions) {
    const owners = new Set<number>();
    for (const ref of part.refs) {
      const at = bind(block, ref, facts);
      if (at === "unresolved") {
        ambiguous = true;
        filtered.fill(true);
      } else if (at !== "outer") {
        columns[at].add(ref.column);
        owners.add(at);
      }
    }
    // Any condition naming two sources links them (=, BETWEEN, IN, a function call): reading
    // a real join as missing would block it, while missing a rare odd one only skips an alert.
    // An OR branch can hold without the others, so an OR links only what every branch names.
    let shared = owners;
    for (const branch of part.branches) {
      const names = new Set(branch.map((ref) => bind(block, ref, facts)));
      shared = new Set([...shared].filter((at) => names.has(at)));
    }
    const [first, ...rest] = shared;
    for (const other of rest) link(first, other);
    if (owners.size === 1) filtered[[...owners][0]] = true;
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) groups.set(find(i), [...(groups.get(find(i)) ?? []), i]);
  return { filtered, columns, ambiguous, groups: [...groups.values()] };
}

type Bound = "empty" | "filter" | "limit";

// PostgreSQL runs nothing under an empty query, pushes a filter down, or stops early at a small
// LIMIT, so a block one of these reaches is no full read. A write runs in full regardless.
function boundedBlocks(plan: LoadPlan): Set<Block> {
  const writes = new Set(plan.writes.map((w) => w.block));
  const reached = new Map<Block, Set<Bound>>();
  const work: [Block, Bound][] = [];
  // ponytail: no index order is followed below the block that sorts, and a CTE used twice stays
  // read when every use is empty; both alert where PostgreSQL may read little.
  const reach = (inner: Block, bound: Bound) => {
    if (writes.has(inner) || (bound === "filter" && !inner.filterable)) return;
    if (bound === "limit" && !inner.streams) {
      // Judged on the catalog facts, as a read in index order under that LIMIT.
      if (inner.ordered) inner.indexOrder ??= inner.ordered;
      return;
    }
    const bounds = reached.get(inner) ?? new Set<Bound>();
    if (bounds.has(bound)) return;
    reached.set(inner, bounds.add(bound));
    work.push([inner, bound]);
  };
  for (const b of plan.blocks) {
    const u = usage(b, null);
    for (const [i, s] of b.sources.entries()) {
      const group = u.groups.find((g) => g.includes(i)) ?? [i];
      for (const inner of s.inner ?? []) {
        if (b.empty) reach(inner, "empty");
        if (group.some((j) => u.filtered[j])) reach(inner, "filter");
        if (b.preview) reach(inner, "limit");
      }
    }
  }
  // A filter reaches every source only when they form one joined group; a LIMIT stops early
  // through any join, as the preview rule already holds.
  for (let next = work.pop(); next; next = work.pop()) {
    const [b, bound] = next;
    if (bound === "filter" && usage(b, null).groups.length !== 1) continue;
    for (const s of b.sources) for (const inner of s.inner ?? []) reach(inner, bound);
  }
  return new Set(reached.keys());
}

// Reads the SQL text only, through the connection's own parser. Never throws: what it cannot
// read gives no finding.
export function planLoad(sql: string, databaseType: string): LoadPlan {
  const plan: LoadPlan = {
    databaseType,
    ...engineFor(databaseType).load(sql),
    hints: [],
    relations: [],
    dependent: new Set(),
  };
  const seen = new Map<string, Rel>();
  for (const b of plan.blocks) for (const s of b.sources) if (s.rel) seen.set(relKey(s.rel), s.rel);
  for (const l of plan.locks) if (l.rel) seen.set(relKey(l.rel), l.rel);
  plan.relations = [...seen.values()];
  plan.dependent = boundedBlocks(plan);
  // Computed before any catalog fact exists, so a hint never tells the agent about the data.
  plan.hints = hintsFor(plan);
  return plan;
}

// The first group holding a comma-joined source, against the group of the first source: a
// missing join condition is a bug at any size, while an explicit CROSS JOIN is intended. A
// JOIN ... ON the links above cannot read (ON true, a correlated subquery) is no finding.
function unlinkedPair(b: Block, u: Usage): { a: Source; c: Source; comma: boolean } | null {
  const tabled = tableGroups(b, u);
  if (tabled.length < 2) return null;
  const firsts = tabled.map((g) => g.find((i) => b.sources[i].rel) ?? g[0]);
  const by = (kind: Source["joinedBy"]) =>
    tabled.findIndex((g, k) => k > 0 && b.sources[g[0]].joinedBy === kind);
  const missing = by("comma");
  const at = missing > 0 ? missing : by("cross");
  if (at < 0) return null;
  return { a: b.sources[firsts[0]], c: b.sources[firsts[at]], comma: missing > 0 };
}

// Only groups holding a table count: a function, a LATERAL item, a derived table or a CTE in
// FROM is usually correlated with or bounded by its siblings, so pairing with it is no finding.
function tableGroups(b: Block, u: Usage): number[][] {
  return u.groups.filter((g) => g.some((i) => b.sources[i].rel));
}

function hintsFor(plan: LoadPlan): string[] {
  const hints = new Set<string>();
  const writeBlocks = new Set(plan.writes.map((w) => w.block));
  for (const w of plan.writes)
    if (w.block.noWhere) hints.add(`The ${w.op.toUpperCase()} has no WHERE clause.`);
  for (const b of plan.blocks) {
    if (
      !writeBlocks.has(b) &&
      !plan.dependent.has(b) &&
      b.noWhere &&
      !b.preview &&
      b.sources.some((s) => s.rel)
    )
      hints.add("The query reads a table without a WHERE clause.");
    const u = usage(b, null);
    const pair = u.ambiguous ? null : unlinkedPair(b, u);
    if (pair?.comma) hints.add(`No join condition links ${pair.a.alias} and ${pair.c.alias}.`);
  }
  for (const l of plan.locks) hints.add(l.hint);
  return [...hints];
}

// The operator's note first, then the SQL-only hints; undefined when there is nothing.
export function agentMessage(prefix: string | undefined, hints: string[]): string | undefined {
  let note = prefix?.trim() ?? "";
  // A typed note without a final stop must not run into the first hint.
  if (note && hints.length && !/[.!?]$/.test(note)) note += ".";
  const text = [note, ...hints].filter(Boolean).join(" ");
  return text || undefined;
}

// The SQL-only findings while the facts are missing: loading, or not all known.
export function checkLoad(plan: LoadPlan, known: Facts | null): LoadResult {
  const named: Rel[] = [];
  const sizeAware = plan.databaseType === "postgresql";
  const factsOf = (rel?: Rel) => (rel && known ? known.get(relKey(rel)) : undefined);
  // A size rule fires only on a known large estimate.
  const large = (rel: Rel | undefined): boolean => {
    if (!rel || !sizeAware || !known) return false;
    return (factsOf(rel)?.rows ?? 0) >= LARGE_ROWS;
  };
  const name = (rel: Rel): string => {
    named.push(rel);
    return rel.table;
  };
  // Two relations the SQL writes alike (a quoted name with a dot, a qualified name) share a
  // reference: neither carries one, so no estimate is ever tied to the other table.
  const owners = new Map<string, Set<string>>();
  for (const rel of plan.relations)
    owners.set(refOf(rel), (owners.get(refOf(rel)) ?? new Set()).add(relKey(rel)));
  const ownRef = (rel: Rel) => ((owners.get(refOf(rel))?.size ?? 0) > 1 ? undefined : refOf(rel));
  const table = (rel: Rel): Segment => {
    const ref = ownRef(rel);
    return ref ? { code: name(rel), ref } : { code: name(rel) };
  };

  const rowsChanged: Line[] = [];
  const scans: Line[] = [];
  const joins: Line[] = [];
  const locks: Line[] = [];
  const writeOf = new Map(plan.writes.map((w) => [w.block, w]));
  // A sibling with few or unknown rows drives index lookups into the member, which the index
  // rule then judges; a mid-sized table only through a unique column, one row per lookup.
  const bounds = (b: Block, u: Usage, group: number[], i: number, ordered?: number | string) => {
    const unique = factsOf(b.sources[i].rel)?.unique;
    return group.some((j) => {
      const other = b.sources[j];
      if (j === i) return false;
      if (ordered === j) return true;
      // A function or LATERAL item reading a sibling yields rows per row it reads, so it bounds
      // no more than that sibling; one built from literals bounds like VALUES.
      if (!other.rel) return other.reads === undefined || other.reads?.length === 0;
      const rows = factsOf(other.rel)?.rows;
      if (rows == null || rows <= PREVIEW_LIMIT) return true;
      if (rows >= LARGE_ROWS) return false;
      return unique == null || unique.some((key) => key.every((c) => u.columns[i].has(c)));
    });
  };

  for (const w of plan.writes) {
    const target = w.block.sources[w.target]?.rel;
    if (!target || w.block.empty) continue;
    // Every row only when nothing else in the statement can limit the target.
    if (w.block.noWhere && w.block.sources.length === 1) {
      rowsChanged.push([
        "Without a ",
        kw("WHERE"),
        " filter, ",
        kw(w.op.toUpperCase()),
        w.op === "update" ? " changes every row in " : " removes every row from ",
        table(target),
      ]);
    }
  }

  for (const b of plan.blocks) {
    if (b.empty) continue;
    const write = writeOf.get(b);
    const u = usage(b, known);
    const order = b.indexOrder;
    const orderedAt = order && bind(b, { table: order.table, column: order.columns[0] }, known);
    for (const [i, s] of b.sources.entries()) {
      if (!s.rel || s.sampled || plan.dependent.has(b)) continue;
      const f = factsOf(s.rel);
      const ordered = orderedAt === i ? order?.columns : undefined;
      if (ordered && f?.rls === false) {
        // Without the index list nothing says the order is not served, as for a filter.
        if (f.leading == null) continue;
        if (ordered.every((c) => f.leading?.has(c))) continue;
      }
      // A join reads every matching row: unless some member of the joined group is filtered
      // on its own, or bounds this one (see bounds), every member is read in full.
      const group = u.groups.find((g) => g.includes(i)) ?? [i];
      const unfiltered = !group.some((j) => u.filtered[j]);
      // A small LIMIT stops the join early, whatever bounds its members.
      if (unfiltered && b.preview && f && f.rows !== null && !f.kind && f.rls === false) continue;
      if (unfiltered && !bounds(b, u, group, i, orderedAt)) {
        if (write?.target === i) {
          // A write with no WHERE at all already has its rows-changed line.
          if ((!b.noWhere || b.sources.length > 1) && large(s.rel))
            rowsChanged.push([
              "Without a filter on ",
              table(s.rel),
              ", ",
              kw(write.op.toUpperCase()),
              write.op === "update" ? " may change every row" : " may remove every row",
            ]);
          continue;
        }
        if (!large(s.rel)) continue;
        scans.push(
          b.sources.length === 1 && b.noWhere
            ? ["Without a ", kw("WHERE"), " filter, the query reads every row in ", table(s.rel)]
            : ["Without a filter on ", table(s.rel), ", the query reads every row"],
        );
        continue;
      }
      if (u.ambiguous || !large(s.rel)) continue;
      if (f?.indexed == null) continue;
      const indexed = f.indexed;
      const cols = [...u.columns[i]];
      // An expression index (lower(email)) may serve a wrapped filter; the list cannot say which.
      const expressions = [...indexed].some((name) => name.includes("("));
      if (!cols.length || expressions || cols.some((c) => indexed.has(c))) continue;
      const line: Line = ["Without an index on "];
      cols.forEach((c, k) => {
        if (k) line.push(k === cols.length - 1 ? " or " : ", ");
        line.push(code(c));
      });
      line.push(", the query may scan all of ", table(s.rel));
      if (b.limited) line.push(", even with ", kw("LIMIT"));
      scans.push(line);
    }
    const pair = u.ambiguous ? null : unlinkedPair(b, u);
    if (!pair) continue;
    // An explicit CROSS JOIN is flagged only when every group's size is known to be large together.
    const size = (group: number[]) => {
      // A filtered group may hold a few rows: its size is unknown, so the pairing is no claim.
      if (group.some((j) => u.filtered[j])) return null;
      const rows = group.map((i) => {
        const rel = b.sources[i].rel;
        return rel ? factsOf(rel)?.rows : null;
      });
      return rows.some((r) => r == null) ? null : Math.max(...(rows as number[]));
    };
    const sizes = tableGroups(b, u).map(size);
    const product = sizes.some((s) => s === null)
      ? null
      : (sizes as number[]).reduce((p, s) => p * s, 1);
    if (!pair.comma && (product === null || product < LARGE_ROWS)) continue;
    for (const s of [pair.a, pair.c]) if (s.rel) name(s.rel);
    joins.push([
      ...(pair.comma ? ["Without a join condition"] : ["With ", kw("CROSS JOIN")]),
      ", each row in ",
      code(pair.a.alias),
      " pairs with every row in ",
      code(pair.c.alias),
    ]);
  }

  for (const l of plan.locks) {
    if (!l.rel) locks.push(l.line("the tables it covers"));
    else if (large(l.rel)) locks.push(l.line(table(l.rel)));
  }

  const estimates: LoadResult["estimates"] = [];
  const shown = new Set<string>();
  for (const rel of named) {
    const rows = factsOf(rel)?.rows;
    const ref = ownRef(rel);
    if (rows == null || !ref || shown.has(relKey(rel))) continue;
    shown.add(relKey(rel));
    estimates.push({ table: rel.table, ref, rows });
  }
  const lines = [...rowsChanged, ...scans, ...joins, ...locks];
  return {
    lines,
    estimates,
    heavy: lines.length > 0,
  };
}
