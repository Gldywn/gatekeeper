// What a program can judge on a drawn screen. Each rule returns what breaks it: add one to
// `rules` and every screen is checked against it.
// `by` says how far it is from right, in pixels, for a known fault not to hide a worse one.
export type Finding = { rule: string; what: string; by: number; detail: string };
type Broken = Omit<Finding, "rule">;

const blocked: string[] = [];
document.addEventListener("securitypolicyviolation", (event) => {
  if (event.effectiveDirective.startsWith("style-src")) blocked.push(event.effectiveDirective);
});

const round = (n: number) => Math.round(n * 100) / 100;
const px = (value: string) => Number.parseFloat(value) || 0;
const name = (e: Element) =>
  e.tagName.toLowerCase() +
  Array.from(e.classList, (c) =>
    ["hover", "focus-visible", "focus-within"].includes(c) ? "" : `.${c}`,
  ).join("");
const seen = (e: Element) => {
  const { width, height } = e.getBoundingClientRect();
  return width > 1 && height > 1 && getComputedStyle(e).visibility !== "hidden";
};
// The result grid scrolls, crops and lays out its own cells.
const ours = (e: Element) => !e.closest(".tabulator") && seen(e);
const drawn = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("*")].filter((e) => !e.closest("svg") && ours(e));

// The sheet in front, if one is open.
const sheet = () =>
  [...document.querySelectorAll("dialog[open]")].at(-1) ??
  document.querySelector(".flow, .preferences .settings-card");

// The boxes a block has to hold. A decoration may run over its edge.
function contents(e: Element) {
  return [...e.childNodes].flatMap((node) => {
    if (node instanceof Text) {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects(), ({ right, bottom }) => ({
        right,
        bottom,
        margin: 0,
      }));
    }
    if (!(node instanceof Element) || node.ariaHidden === "true" || !seen(node)) return [];
    const { position, marginBottom } = getComputedStyle(node);
    if (["absolute", "fixed"].includes(position)) return [];
    const { right, bottom } = node.getBoundingClientRect();
    return [{ right, bottom, margin: px(marginBottom) }];
  });
}

// Measures again with some styles changed, then puts them back.
function measured<T>(e: HTMLElement, styles: Record<string, string>, read: () => T) {
  const before = e.style.cssText;
  for (const [key, value] of Object.entries(styles)) e.style.setProperty(key, value);
  const result = read();
  e.style.cssText = before;
  if (!before) e.removeAttribute("style");
  return result;
}

function stretchedRows(e: HTMLElement): Broken[] {
  const style = getComputedStyle(e);
  const rows = () => getComputedStyle(e).gridTemplateRows.split(" ").map(px);
  if (style.display !== "grid" || rows().length < 2) return [];
  const now = rows();
  const needed = measured(e, { "align-content": "start" }, rows);
  const by = Math.max(...now.map((row, i) => row - needed[i]));
  return by > 2
    ? [{ what: name(e), by, detail: `rows of ${now.map(round)} for ${needed.map(round)}` }]
    : [];
}

function emptyBottom(e: HTMLElement): Broken[] {
  const style = getComputedStyle(e);
  const row = style.display.includes("flex") && !style.flexDirection.startsWith("column");
  if (row || style.display.startsWith("inline") || /^(TEXTAREA|SELECT|INPUT)$/.test(e.tagName))
    return [];
  const held = contents(e);
  if (!held.length) return [];
  const height = () => e.getBoundingClientRect().height;
  const spare =
    e.getBoundingClientRect().bottom -
    px(style.borderBottomWidth) -
    px(style.paddingBottom) -
    Math.max(...held.map((b) => b.bottom + b.margin));
  if (spare <= 10) return [];
  // A height the styles ask for is meant, and so is the one a neighbour on the same line gives.
  const own = measured(e, { height: "auto", "min-height": "0" }, height);
  const { top, bottom } = e.getBoundingClientRect();
  const beside = [...(e.parentElement?.children ?? [])].some((other) => {
    const b = other.getBoundingClientRect();
    return other !== e && seen(other) && b.top < bottom && b.bottom > top;
  });
  return own < height() - 2 || beside
    ? []
    : [{ what: name(e), by: spare, detail: `${round(spare)} empty under its content` }];
}

function clipped(e: HTMLElement): Broken[] {
  const style = getComputedStyle(e);
  const cuts = (value: string) => value === "hidden" || value === "clip";
  const box = e.getBoundingClientRect();
  const held = contents(e);
  const under = Math.max(0, ...held.map((b) => b.bottom - box.bottom));
  const beyond = Math.max(0, ...held.map((b) => b.right - box.right));
  const found: Broken[] = [];
  if (cuts(style.overflowY) && under > 1)
    found.push({ what: name(e), by: under, detail: `${round(under)} cut at the bottom` });
  if (cuts(style.overflowX) && beyond > 1 && style.textOverflow !== "ellipsis")
    found.push({ what: name(e), by: beyond, detail: `${round(beyond)} cut on the right` });
  return found;
}

// A larger drawing is a decoration, cropped on purpose like the honeycombs of the headers.
const icons = () =>
  [...document.querySelectorAll("svg")].filter(
    (svg) => ours(svg) && !svg.querySelector("use") && svg.getBoundingClientRect().width <= 80,
  );

// A mark that runs over its box is cut. One drawn right up to the edge also loses that edge
// when the box falls between two pixels.
function cutMark(svg: SVGSVGElement): Broken[] {
  const view = svg.viewBox.baseVal;
  if (!view?.height || getComputedStyle(svg).overflow === "visible") return [];
  const box = svg.getBoundingClientRect();
  const scale = Math.min(box.height / view.height, box.width / view.width);
  let room = Number.POSITIVE_INFINITY;
  for (const shape of svg.querySelectorAll<SVGGeometryElement>("path, circle, rect")) {
    const { stroke, strokeWidth } = getComputedStyle(shape);
    const half = stroke === "none" ? 0 : (px(strokeWidth) * scale) / 2;
    const { top, right, bottom, left } = shape.getBoundingClientRect();
    room = Math.min(
      room,
      Math.min(top - box.top, box.bottom - bottom, left - box.left, box.right - right) - half,
    );
  }
  const pixel = 1 / devicePixelRatio;
  const between = [box.top, box.right, box.bottom, box.left].some(
    (edge) => Math.abs(edge / pixel - Math.round(edge / pixel)) > 0.05,
  );
  return room < (between ? pixel / 2 : -pixel / 2)
    ? [
        {
          what: name(svg.parentElement ?? svg),
          by: -room,
          detail: `${round(room)} between the mark and its edge`,
        },
      ]
    : [];
}

// The square or round frame that holds nothing but this icon.
function frameOf(svg: SVGSVGElement) {
  const layer = svg.previousElementSibling;
  if (layer instanceof SVGSVGElement && layer.getBoundingClientRect().width > 80) return layer;
  for (let e = svg.parentElement, i = 0; e && i < 3; e = e.parentElement, i++) {
    const { width, height } = e.getBoundingClientRect();
    if (e.textContent?.trim() || Math.abs(width - height) > 10 || width > 80) return;
    const style = getComputedStyle(e);
    if (
      e instanceof HTMLButtonElement ||
      (style.display.includes("grid") && style.placeItems === "center") ||
      style.backgroundImage !== "none" ||
      style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
      px(style.borderTopWidth)
    )
      return e;
  }
}

// The centre of what is painted, which the eye reads, not the centre of the svg box. A mark that
// turns has no such centre.
async function leaning(svg: SVGSVGElement): Promise<Broken[]> {
  const frame = frameOf(svg);
  if (!frame || svg.getAnimations({ subtree: true }).length) return [];
  const size = 240;
  const copy = svg.cloneNode(true) as SVGSVGElement;
  // The copy leaves the page and its styles, so each shape takes the values it is drawn with.
  const drawnWith = [
    "display",
    "opacity",
    "fill",
    "stroke",
    "stroke-width",
    "stroke-dasharray",
    "stroke-linecap",
    "stroke-linejoin",
  ];
  const shapes = [copy, ...copy.querySelectorAll("*")];
  [svg, ...svg.querySelectorAll("*")].forEach((shape, i) => {
    const style = getComputedStyle(shape);
    for (const key of drawnWith) shapes[i].setAttribute(key, style.getPropertyValue(key));
  });
  const attributes = { xmlns: "http://www.w3.org/2000/svg", width: size, height: size };
  for (const [key, value] of Object.entries(attributes)) copy.setAttribute(key, `${value}`);
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0, size, size);
  const { data } = context.getImageData(0, 0, size, size);
  let ink = 0;
  let across = 0;
  let down = 0;
  for (let i = 0; i < size * size; i++) {
    const alpha = data[i * 4 + 3];
    ink += alpha;
    across += alpha * ((i % size) + 0.5);
    down += alpha * (Math.floor(i / size) + 0.5);
  }
  if (!ink) return [];
  const box = svg.getBoundingClientRect();
  const around = frame.getBoundingClientRect();
  const scale = Math.min(box.width, box.height) / size;
  const middle = (start: number, length: number) => start + length / 2;
  const x =
    middle(box.x, box.width) - middle(around.x, around.width) + (across / ink - size / 2) * scale;
  const y =
    middle(box.y, box.height) - middle(around.y, around.height) + (down / ink - size / 2) * scale;
  const by = Math.max(Math.abs(x), Math.abs(y));
  return by > 0.5 ? [{ what: name(frame), by, detail: `${round(x)} right, ${round(y)} down` }] : [];
}

// An empty inline block rests on the same baseline as generated text.
function baseline(node: Element) {
  const probe = document.createElement("i");
  probe.style.display = "inline-block";
  node.prepend(probe);
  const start = probe.getBoundingClientRect();
  probe.remove();
  return start;
}

function badges(): Broken[] {
  const context = document.createElement("canvas").getContext("2d")!;
  return drawn(document.body).flatMap((node) => {
    if (node.childElementCount || !node.textContent?.trim() || node instanceof HTMLButtonElement)
      return [];
    const style = getComputedStyle(node);
    if (
      !px(style.borderTopLeftRadius) ||
      (style.backgroundColor === "rgba(0, 0, 0, 0)" && style.backgroundImage === "none")
    )
      return [];
    const frame = node.getBoundingClientRect();
    if (frame.height > 2.4 * px(style.fontSize)) return [];
    const label = document.createElement("span");
    label.append(...node.childNodes);
    node.append(label);
    const start = baseline(label);
    const single = label.getClientRects().length === 1;
    const text = label.getBoundingClientRect();
    label.replaceWith(...label.childNodes);
    if (!single) return [];
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    // A clipped tag shows an ellipsis in place of its right edge.
    const x =
      node.scrollWidth > node.clientWidth ? 0 : text.x + text.width / 2 - frame.x - frame.width / 2;
    const y = start.y - context.measureText("H").actualBoundingBoxAscent / 2 - middle(frame);
    const by = Math.max(Math.abs(x), Math.abs(y));
    return by > 0.5
      ? [{ what: name(node), by, detail: `${round(x)} right, ${round(y)} down` }]
      : [];
  });
}

function inkBounds(): Broken[] {
  const size = 320;
  const scale = 4;
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  context.canvas.width = context.canvas.height = size;
  return visible("gk-initials, img").flatMap((node) => {
    const image = node instanceof HTMLImageElement;
    const frame = image ? node : node.parentElement!;
    const box = frame.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (image && (!px(style.paddingLeft) || box.width > 80)) return [];
    context.clearRect(0, 0, size, size);
    context.save();
    context.translate(size / 2, size / 2);
    context.scale(scale, scale);
    context.translate(-box.width / 2, -box.height / 2);
    if (image) {
      const left = px(style.paddingLeft);
      const top = px(style.paddingTop);
      context.drawImage(
        node,
        left,
        top,
        box.width - left - px(style.paddingRight),
        box.height - top - px(style.paddingBottom),
      );
    } else {
      const start = baseline(node);
      context.translate(start.x - box.x, start.y - box.y);
      if (style.transform !== "none") context.scale(new DOMMatrix(style.transform).a, 1);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      context.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
      context.fillText(node.getAttribute("data-label") ?? node.textContent ?? "", 0, 0);
    }
    context.restore();
    // Read the painted edges independently of the correction used to position the letters.
    const { data } = context.getImageData(0, 0, size, size);
    let left = size,
      top = size,
      right = 0,
      bottom = 0;
    for (let i = 0; i < size * size; i++) {
      if (data[i * 4 + 3] < 128) continue;
      const column = i % size;
      const row = Math.floor(i / size);
      left = Math.min(left, column);
      right = Math.max(right, column + 1);
      top = Math.min(top, row);
      bottom = Math.max(bottom, row + 1);
    }
    if (!right) return [];
    const x = (left + right - size) / (2 * scale);
    const y = (top + bottom - size) / (2 * scale);
    const width = (right - left) / scale;
    const room = box.width * (image ? 1 : 0.82);
    const by = Math.max(Math.abs(x), Math.abs(y), width - room);
    return by > 0.5
      ? [
          {
            what: name(frame),
            by,
            detail: `${round(x)} right, ${round(y)} down, ${round(width)} wide in ${round(room)}`,
          },
        ]
      : [];
  });
}

const token = (key: string) => px(getComputedStyle(document.documentElement).getPropertyValue(key));
const visible = (selector: string) => [...document.querySelectorAll(selector)].filter(seen);
const middle = (box: DOMRect) => box.top + box.height / 2;

function windows() {
  const issues: Broken[] = [];
  function expect(e: Element, detail: string, actual: number, target: number) {
    const by = Math.abs(actual - target);
    if (by > 0.5)
      issues.push({
        what: name(e),
        by,
        detail: `${detail} at ${round(actual)}, expected ${round(target)}`,
      });
  }
  function cross(e: Element, right: number, y: number) {
    const box = e.getBoundingClientRect();
    expect(e, "right edge", box.right, right);
    expect(e, "center", middle(box), y);
    expect(e, "width", box.width, token("--close-size"));
    expect(e, "height", box.height, token("--close-size"));
  }
  for (const actions of visible(".title-actions")) {
    const title = document.querySelector("header strong")!.getBoundingClientRect();
    const gap = actions.getBoundingClientRect().left - title.right;
    if (gap < token("--s2"))
      issues.push({
        what: name(actions),
        by: token("--s2") - gap,
        detail: "too close to the title",
      });
    const invite = actions.querySelector<HTMLButtonElement>(".setup-link")!;
    const label = actions.querySelector(".app-settings span")!;
    if (seen(invite) === invite.hidden || seen(label) !== invite.hidden)
      issues.push({
        what: name(actions),
        by: 1,
        detail: "show either Connect an agent or the Settings label",
      });
  }
  let parent = document
    .querySelector("body:has(> .issue-draft[open]) main > .engine-list")
    ?.getBoundingClientRect();
  for (const sheet of visible("dialog.app-sheet[open]")) {
    const frameBox = sheet.getBoundingClientRect();
    const confirm = sheet.matches(".confirm-change");
    if (parent || confirm) {
      const y = parent ? middle(parent) : innerHeight / 2;
      const inset = token("--confirm-inset") + frameBox.height / 2;
      expect(
        sheet,
        "vertical center",
        middle(frameBox),
        Math.max(inset, Math.min(y, innerHeight - inset)),
      );
      expect(sheet, "horizontal center", frameBox.left + frameBox.width / 2, innerWidth / 2);
    } else {
      expect(sheet, "top", frameBox.top, token("--sheet-top"));
    }
    parent = frameBox;
    if (confirm) continue;
    const head = sheet.querySelector(".panel-head");
    const title = head?.querySelector(".panel-title");
    const close = head?.querySelector(".close");
    const frame = head?.parentElement;
    if (!frame || !title || !seen(title) || !close || !seen(close)) {
      issues.push({ what: name(sheet), by: 1, detail: "missing header, title or close button" });
      continue;
    }
    const box = frame.getBoundingClientRect();
    const border = getComputedStyle(frame);
    // The context may wrap. The first line must stay put.
    const center = head.matches(":has(.connection-token, .panel-title .destination)")
      ? middle(head.getBoundingClientRect())
      : frameBox.top + px(border.borderTopWidth) + token("--sheet-header") / 2;
    expect(title, "center", middle(title.getBoundingClientRect()), center);
    cross(close, box.right - px(border.borderRightWidth) - token("--pad"), center);
  }

  for (const art of visible(".pane-list .vignette")) {
    const box = art.getBoundingClientRect();
    const icon = art.lastElementChild!.getBoundingClientRect();
    // WebKit rounds the two layers independently, even when their centres match in layout.
    for (const inset of [icon.left - box.left, icon.top - box.top]) {
      const by = Math.abs(inset - Math.round(inset));
      if (by > 0.01)
        issues.push({ what: name(art), by, detail: `fractional inset ${round(inset)}` });
    }
    if (!art.closest(".compact")) continue;
    const row = art.closest(".pane-body")!.querySelector(".ix-row")!;
    const mark = row.querySelector(".ix-mark")!.getBoundingClientRect();
    const title = row.querySelector(".ix-title")!.getBoundingClientRect();
    expect(art, "status column", box.left + box.width / 2, mark.left + mark.width / 2);
    expect(art, "title column", art.nextElementSibling!.getBoundingClientRect().left, title.left);
  }
  for (const lock of visible(".mention > .ct-mini-lock")) {
    const box = lock.getBoundingClientRect();
    const mark = lock.parentElement!.querySelector(".mini-cell")!.getBoundingClientRect();
    expect(lock, "center", middle(box), middle(mark));
    if (box.right >= mark.left)
      issues.push({ what: name(lock), by: box.right - mark.left, detail: "lock touches initials" });
  }
  for (const bar of visible(".map-line")) {
    const rect = bar.getBoundingClientRect();
    expect(bar, "stable status line", rect.height, 38);
    const action = bar.querySelector("button")!;
    const box = action.getBoundingClientRect();
    expect(action, "right edge", box.right, rect.right);
    expect(action, "hit width", box.width, 82);
    expect(action, "hit height", box.height, rect.height);
    const icon = action.querySelector("svg")!.getBoundingClientRect();
    expect(action, "panel width", icon.width, 17);
    expect(action, "panel height", icon.height, 17);
    expect(action, "panel center", middle(icon), middle(rect));
    const overflow = Math.max(
      box.right - rect.right,
      bar.firstElementChild!.getBoundingClientRect().right - box.left,
      ...[...bar.firstElementChild!.children].map(
        (node) => node.getBoundingClientRect().right - box.left,
      ),
      action.scrollWidth - action.clientWidth,
    );
    if (overflow > 1) issues.push({ what: name(bar), by: overflow, detail: "Details is clipped" });
  }
  for (const bar of visible(".pane-tabs")) {
    const rect = bar.getBoundingClientRect();
    const audit = bar.querySelector("#tabAudit")!;
    const box = audit.getBoundingClientRect();
    expect(bar, "fixed edge", box.right + px(getComputedStyle(bar).paddingRight), rect.right);
    expect(bar, "top", box.top, rect.top);
    expect(bar, "height", box.height, rect.height - px(getComputedStyle(bar).borderBottomWidth));
    for (const tab of bar.children) {
      const bounds = tab.getBoundingClientRect();
      for (const child of tab.children) {
        const content = child.getBoundingClientRect();
        const over = Math.max(bounds.left - content.left, content.right - bounds.right);
        if (over > 1) issues.push({ what: name(tab), by: over, detail: "tab content overflows" });
      }
      if (tab !== audit && tab.getBoundingClientRect().right > box.left)
        issues.push({
          what: name(tab),
          by: tab.getBoundingClientRect().right - box.left,
          detail: "overlaps Audit Trail",
        });
    }
  }
  for (const tab of visible(".pane-tab.focus-visible, .tabs button.focus-visible")) {
    const style = getComputedStyle(tab);
    const gap = Math.min(px(style.paddingLeft), px(style.paddingRight)) + px(style.outlineOffset);
    if (!px(style.outlineWidth) || gap < 2)
      issues.push({ what: name(tab), by: 2 - gap, detail: "focus ring touches content" });
  }
  for (const tools of visible(".res-tools")) {
    const first = tools.querySelector(".flyout")!.getBoundingClientRect();
    for (const button of tools.querySelectorAll(".flyout")) {
      if (!seen(button)) continue;
      const box = button.getBoundingClientRect();
      expect(button, "height", box.height, first.height);
      expect(button, "center", middle(box), middle(first));
    }
  }

  for (const card of visible(".results-overlay[open] > .results-card")) {
    const bottom = document.querySelector("body > header")!.getBoundingClientRect().bottom;
    const by = bottom - card.getBoundingClientRect().top;
    if (by > 0) issues.push({ what: name(card), by, detail: `${by} px into the title bar` });
  }
  for (const close of visible(".pane-close, .results-card > .panel-head > .detail-close")) {
    const line = close.parentElement!;
    const content =
      close.closest(".results-card")?.querySelector(".res") ??
      close.closest("#queue") ??
      document.querySelector("#detail")!;
    const style = getComputedStyle(line);
    const y =
      middle(line.getBoundingClientRect()) + (px(style.paddingTop) - px(style.paddingBottom)) / 2;
    cross(close, content.getBoundingClientRect().right, y);
    if (line.matches('.request-title:has(+ #detailBody .rq-row[aria-expanded="true"])'))
      expect(line, "header center", y, middle(line.getBoundingClientRect()));
  }
  return issues;
}

export function keyboardFocus(node: Element, active: boolean) {
  node.classList.toggle("focus-visible", active);
  for (let n: Element | null = node; n; n = n.parentElement)
    n.classList.toggle("focus-within", active);
}

// The snapshot is already saved. A composite field can draw its ring on its wrapper.
function focusRings(): Broken[] {
  const issues: Broken[] = [];
  const root = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body;
  const focused = root.querySelector(".focus-visible");
  if (focused) keyboardFocus(focused, false);
  document.body.removeAttribute("data-pointer");
  const honey = measured(
    document.body,
    { "outline-color": "var(--honey)" },
    () => getComputedStyle(document.body).outlineColor,
  );
  const targets =
    "button, input, select, textarea, a[href], summary, [tabindex], [contenteditable]";
  const rings = new Map<Element, Element>();
  for (const node of root.querySelectorAll<HTMLElement>(targets)) {
    if (!seen(node) || node.matches(":disabled") || node.closest("[inert]")) continue;
    if (node.tabIndex < 0 && !node.matches("button, input, select, textarea, a[href]")) continue;
    keyboardFocus(node, true);
    // The edit pencil fades in as the rail opens.
    for (const animation of node.getAnimations())
      if (animation instanceof CSSTransition) animation.finish();
    let count = 0;
    for (let n: Element | null = node; n && n !== root; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (
        style.outlineStyle === "solid" &&
        style.outlineWidth === "2px" &&
        style.outlineColor === honey &&
        style.clipPath === "none" &&
        style.opacity !== "0"
      ) {
        count++;
        rings.set(node, n);
      }
    }
    if (count !== 1)
      issues.push({ what: name(node), by: 1, detail: `${count} visible honey focus rings` });
    if (
      node.matches(".map-title") &&
      getComputedStyle(node.parentElement!).overflow !== "visible"
    ) {
      const style = getComputedStyle(node);
      const by = px(style.outlineOffset) + px(style.outlineWidth);
      if (by > 0) issues.push({ what: name(node), by, detail: "card clips the focus ring" });
    }
    if (node.matches(".bunch > button.lined")) {
      const row = getComputedStyle(node);
      const card = getComputedStyle(node.parentElement!);
      if (
        (node.matches(":first-child") && row.borderTopLeftRadius !== card.borderTopLeftRadius) ||
        (node.matches(":last-child") && row.borderBottomLeftRadius !== card.borderBottomLeftRadius)
      )
        issues.push({ what: name(node), by: 1, detail: "focus ring misses the card corners" });
    }
    keyboardFocus(node, false);
  }
  // Changing an inherited style for every row would restyle the whole list for each one.
  document.body.toggleAttribute("data-pointer", true);
  for (const [node, ring] of rings) {
    const shadow = ring === node ? undefined : getComputedStyle(ring).boxShadow;
    keyboardFocus(node, true);
    const style = getComputedStyle(ring);
    if (style.outlineStyle !== "none" || (shadow !== undefined && style.boxShadow !== shadow))
      issues.push({ what: name(node), by: 1, detail: "keyboard ring after pointer focus" });
    keyboardFocus(node, false);
  }
  document.body.removeAttribute("data-pointer");
  if (focused) keyboardFocus(focused, true);

  // Run last because a pointer outside a menu dismisses it.
  const pointer = () => document.dispatchEvent(new PointerEvent("pointerdown"));
  const expectPointer = (expected: boolean, detail: string) => {
    if (document.body.hasAttribute("data-pointer") !== expected)
      issues.push({ what: "body", by: 1, detail });
  };
  pointer();
  expectPointer(true, "pointerdown did not set pointer mode");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
  expectPointer(true, "modifier alone showed keyboard focus");
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true }));
  expectPointer(true, "copy showed keyboard focus");
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", altKey: true }));
  document.dispatchEvent(new FocusEvent("focusin"));
  expectPointer(false, "modified navigation did not show keyboard focus");
  const field = root.querySelector("textarea:read-write, input[type=search]:read-write");
  if (field) {
    pointer();
    for (const key of ["a", "ArrowLeft"]) {
      field.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expectPointer(true, `${key} while editing showed keyboard focus`);
    }
    field.dispatchEvent(new FocusEvent("focusin"));
    expectPointer(true, "refocusing the same field showed keyboard focus");
    document.body.dispatchEvent(new FocusEvent("focusin"));
    expectPointer(false, "keyboard focus stayed hidden after editing");
    pointer();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    pointer();
    document.body.dispatchEvent(new FocusEvent("focusin"));
    expectPointer(true, "a click after editing showed keyboard focus");
  }
  pointer();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  expectPointer(false, "Tab did not restore keyboard mode");
  return issues;
}

function panels(): Broken[] {
  // A solid base must still hide text when WebKit skips the effect above it.
  const context = document.createElement("canvas").getContext("2d")!;
  return visible(".mode-sheet, .mode-help, #details, .draft-list").flatMap((panel) => {
    const style = getComputedStyle(panel);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = style.backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const alpha = (context.getImageData(0, 0, 1, 1).data[3] / 255) * Number(style.opacity);
    return alpha === 1
      ? []
      : [{ what: name(panel), by: 1 - alpha, detail: `opacity ${round(alpha)}` }];
  });
}

function connectionGaps(): Broken[] {
  const full = token("--connection-gap");
  const compact = token("--label-gap");
  return visible(":is(.destination, .mention) > .mini-cell").flatMap((mark) => {
    const label = mark.nextSibling;
    if (!label) return [];
    // In prose the name is a text node. Measure its first line, including any extra margin.
    const range = document.createRange();
    range.selectNode(label);
    const first = range.getClientRects()[0];
    if (!first) return [];
    const box = mark.getBoundingClientRect();
    if (mark.closest(".connection-token")) {
      const by = Math.max(
        Math.abs(first.top - box.bottom - token("--s2")),
        -first.left,
        first.right - innerWidth,
      );
      return by > 0.5 ? [{ what: name(mark), by, detail: "connection hint outside its slot" }] : [];
    }
    const gap = first.left - box.right;
    const by = Math.min(Math.abs(gap - full), Math.abs(gap - compact));
    return by > 0.5
      ? [
          {
            what: name(mark.parentElement!),
            by,
            detail: `gap ${round(gap)}, expected ${compact} or ${full}`,
          },
        ]
      : [];
  });
}

// AppKit ignores a press when another native control intersects the button.
// Commands outside the form body are clipped before the footer is laid out.
function editorButtons(): Broken[] {
  const button = document.querySelector<HTMLElement>(".profile footer [data-control=test]");
  if (!button) return [];
  const { top, width, height } = button.getBoundingClientRect();
  const form = document.querySelector(".profile .formbody")!;
  const body = form.getBoundingClientRect();
  if (form.querySelector(".command:nth-child(20)") && form.scrollTop === 0)
    return [{ what: name(form), by: 1, detail: "command list did not scroll" }];
  const by = Math.max(body.bottom - top, 16 - height, 5 * button.innerText.length - width);
  return by > 0
    ? [{ what: name(button), by, detail: "native button overlaps the body or is too small" }]
    : [];
}

const rules: Record<string, () => Broken[] | Promise<Broken[]>> = {
  schemaInset: () =>
    visible(".map-cluster .map-fold").flatMap((button) => {
      const frame = button.parentElement!.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const top = box.top - frame.top,
        right = frame.right - box.right;
      const expected = (8 * box.width) / 28;
      const by = Math.max(
        Math.abs(top - expected),
        Math.abs(right - expected),
        Math.abs(top - right),
      );
      return by > 0.01
        ? [{ what: name(button), by, detail: `group inset ${top} top, ${right} right` }]
        : [];
    }),
  loader: () => [
    ...visible("#listSchema:has(> .loading-cover) > :not(.loading-cover)").map((el) => ({
      what: name(el),
      by: 1,
      detail: "still visible behind the panel loader",
    })),
    ...visible(":not(body) > .loading-cover > svg").flatMap((svg) => {
      const { width, height } = svg.getBoundingClientRect();
      const by = Math.max(Math.abs(width - 220 * 0.74), Math.abs(height - 180 * 0.74));
      return by > 1
        ? [{ what: name(svg), by, detail: `panel loader is ${round(width)} × ${round(height)}` }]
        : [];
    }),
  ],
  policy: () => blocked.map((directive) => ({ what: directive, by: 1, detail: "an inline style" })),
  motion: () => {
    if (!document.querySelector(":is(.app-sheet, .results-overlay)[open]")) return [];
    return document.getAnimations().flatMap(({ effect, playState }) => {
      if (!(effect instanceof KeyframeEffect) || playState !== "running") return [];
      const target = effect.target;
      if (!target || target.closest("dialog") || effect.getTiming().iterations !== Infinity)
        return [];
      return [{ what: name(target), by: 1, detail: "still animating under the veil" }];
    });
  },
  windows,
  panels,
  connectionGaps,
  connectionHover: () =>
    visible(".ct-tip, .connection-token.hover .name-text, .chip-name.hover[title]").map((e) => ({
      what: name(e),
      by: 1,
      detail: "connection name shown on hover",
    })),
  fieldFocus: () =>
    visible('[aria-invalid="true"][aria-describedby~="field-error"]')
      .filter((field) => field !== document.activeElement)
      .map((field) => ({ what: name(field), by: 1, detail: "invalid field lost focus" })),
  tableList: () =>
    visible(".tables .key-guide").flatMap((legend) => {
      const body = legend.closest(".flowbody")!;
      const by = legend.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
      return by > 1 ? [{ what: name(legend), by, detail: "legend scrolls out of sight" }] : [];
    }),
  editorButtons,
  conversationInsets: () =>
    visible(".new-q, .messages .sql-toggle").flatMap((button) => {
      const bar = button.parentElement!;
      const box = button.getBoundingClientRect();
      const bounds = bar.getBoundingClientRect();
      const gap = box.top - bounds.top + bar.scrollTop;
      return gap < 3 ? [{ what: name(button), by: 3 - gap, detail: "touches the divider" }] : [];
    }),
  resultMenu: () =>
    visible(".grid-slot > .res .flyout-menu").flatMap((menu) => {
      const pane = menu.closest(".pane-body")!.getBoundingClientRect();
      const box = menu.getBoundingClientRect();
      const by = Math.max(pane.left - box.left, box.right - pane.right);
      return by > 1 ? [{ what: name(menu), by, detail: "result menu clipped" }] : [];
    }),
  previewRows: () =>
    visible(".partial > .res .tabulator-tableholder").flatMap((holder) => {
      const row = holder.querySelectorAll(".tabulator-row")[2];
      if (!row) return [];
      const bottom = holder.getBoundingClientRect().top + holder.clientHeight;
      const by = row.getBoundingClientRect().bottom - bottom;
      return by > 1 ? [{ what: name(row), by, detail: "last preview row clipped" }] : [];
    }),
  resultGrid: () =>
    visible(".gk-grid.tabulator").flatMap((grid) => {
      const box = grid.getBoundingClientRect();
      const header = grid.querySelector(".tabulator-header")?.getBoundingClientRect();
      const rows = grid.querySelector(".tabulator-tableholder")?.getBoundingClientRect();
      if (!header?.height || !rows?.height)
        return [{ what: name(grid), by: 1, detail: "missing header or rows" }];
      const by = Math.max(box.top - header.top, rows.bottom - box.bottom);
      return by > 1 ? [{ what: name(grid), by, detail: `${round(by)} outside the grid` }] : [];
    }),
  space: () => {
    const front = sheet();
    if (!(front instanceof HTMLElement)) return [];
    // Under a height the styles give the sheet, what its content leaves free is meant.
    const height = () => front.getBoundingClientRect().height;
    const given = measured(front, { height: "fit-content" }, height) < height() - 2;
    return [front, ...drawn(front)].flatMap((e) => [
      ...stretchedRows(e),
      ...(given ? [] : emptyBottom(e)),
    ]);
  },
  clipped: () => drawn(document.body).flatMap(clipped),
  mark: () => icons().flatMap(cutMark),
  badges,
  inkBounds,
  centre: async () => (await Promise.all(icons().map(leaning))).flat(),
  focusRings,
};

export async function check() {
  const found = new Map<string, Finding>();
  for (const [rule, broken] of Object.entries(rules))
    for (const b of await broken()) found.set(`${rule} ${b.what} ${b.detail}`, { rule, ...b });
  return [...found.values()];
}
