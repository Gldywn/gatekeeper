type Run = { start: number; end: number; tag?: "strong" | "code" };

// Keep source offsets. A closing delimiter can change the layout without adding a word.
export function replyRuns(text: string) {
  const runs: Run[] = [];
  let plain = 0;
  let open = -1;
  let delimiter = "";
  for (const match of text.matchAll(/`+|\*{2,}|[\r\n]/g)) {
    const at = match.index;
    const token = match[0];
    if (token === "\n" || token === "\r") {
      if (!delimiter.startsWith("```")) open = -1;
      continue;
    }
    if (open < 0) {
      open = at;
      delimiter = token;
      continue;
    }
    if (token !== delimiter) continue;
    const start = open + token.length;
    const code = token === "`";
    if (
      (code || token === "**") &&
      at - start <= 256 &&
      text[open - 1] !== "\\" &&
      text[at - 1] !== "\\" &&
      !/\s/.test(text[start]) &&
      !/\s/.test(text[at - 1]) &&
      (code || !/[*`]/.test(text.slice(start, at)))
    ) {
      if (plain < open) runs.push({ start: plain, end: open });
      runs.push({ start, end: at, tag: code ? "code" : "strong" });
      plain = at + token.length;
      // Bound the DOM even for a reply made entirely of tiny spans.
      if (runs.length >= 256) break;
    }
    open = -1;
  }
  if (plain < text.length) runs.push({ start: plain, end: text.length });
  return runs;
}

export function firstNew(text: string, runs: Run[], from: number) {
  for (const { start, end } of runs) {
    if (end <= from) continue;
    const at = Math.max(start, from);
    const next = text.slice(at, end).search(/\S/);
    if (next >= 0) return at + next;
  }
}

const shown = new WeakMap<Element, { source: string; runs: Run[] }>();

function point(p: Element, raw: number): [Node, number] {
  for (const [i, { start, end, tag }] of shown.get(p)!.runs.entries()) {
    if (raw >= end) continue;
    const node = p.childNodes[i];
    return [tag ? node.firstChild! : node, Math.max(0, raw - start)];
  }
  return [p, p.childNodes.length];
}

export type Arrival = { paragraph: Element; from: number };

// An unfinished delimiter was visible when it arrived. Look again after the span closes.
export function unreadStart({ paragraph, from }: Arrival) {
  const { source, runs } = shown.get(paragraph)!;
  return firstNew(source, runs, from);
}

export function unreadLine(arrival: Arrival) {
  const raw = unreadStart(arrival);
  if (raw === undefined) return;
  const [node, at] = point(arrival.paragraph, raw);
  // A caret at a wrap can belong to the previous line. Measure the character itself.
  const range = document.createRange();
  range.setStart(node, at);
  range.setEnd(node, at + 1);
  return range.getBoundingClientRect();
}

// A span may close around either end of a selection.
function remember(p: Element, runs: Run[]) {
  function rawOffset(node: Node, offset: number) {
    const range = document.createRange();
    range.selectNodeContents(p);
    range.setEnd(node, offset);
    let at = range.toString().length;
    for (const { start, end } of runs) {
      if (at <= end - start) return start + at;
      at -= end - start;
    }
    return 0;
  }
  function endpoint(node: Node, offset: number) {
    if (!p.contains(node)) return () => [node, offset] as [Node, number];
    const raw = rawOffset(node, offset);
    return () => point(p, raw);
  }
  const selection = getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    (!p.contains(selection.anchorNode) && !p.contains(selection.focusNode))
  )
    return;
  const anchor = endpoint(selection.anchorNode!, selection.anchorOffset);
  const focus = endpoint(selection.focusNode!, selection.focusOffset);
  return () => selection.setBaseAndExtent(...anchor(), ...focus());
}

export function replyText(p: Element, source: string): Arrival | undefined {
  const old = shown.get(p);
  if (old?.source === source) return;
  const from = old && source.startsWith(old.source) ? old.source.length : 0;
  const runs = replyRuns(source);
  const added = old?.source.startsWith(source) ? undefined : firstNew(source, runs, from);
  let keep = 0;
  if (from && old) {
    for (const run of old.runs) {
      const next = runs[keep];
      if (!next || run.start !== next.start || run.tag !== next.tag) break;
      if (run.end !== next.end) {
        if (run.end !== from || next.end < from || next.tag || !(p.lastChild instanceof Text))
          break;
        p.lastChild.appendData(source.slice(from, next.end));
      }
      keep++;
    }
  }

  let restore: (() => void) | undefined;
  if (old && keep < old.runs.length) {
    restore = remember(p, old.runs);
    while (p.childNodes.length > keep) p.lastChild!.remove();
  }
  shown.set(p, { source, runs });
  for (const { start, end, tag } of runs.slice(keep)) {
    const text = source.slice(start, end);
    if (!tag) p.append(text);
    else {
      const el = document.createElement(tag);
      el.textContent = text;
      p.append(el);
    }
  }
  restore?.();
  if (added !== undefined) return { paragraph: p, from };
}
