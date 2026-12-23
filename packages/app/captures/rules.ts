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
  Array.from(e.classList, (c) => (c === "hovered" ? "" : `.${c}`)).join("");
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
  for (let e = svg.parentElement, i = 0; e && i < 3; e = e.parentElement, i++) {
    const { width, height } = e.getBoundingClientRect();
    if (e.textContent?.trim() || Math.abs(width - height) > 4 || width > 80) return;
    const style = getComputedStyle(e);
    if (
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
  const drawnWith = ["display", "opacity", "fill", "stroke", "stroke-width", "stroke-dasharray"];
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
  return by >= 0.5
    ? [{ what: name(frame), by, detail: `${round(x)} right, ${round(y)} down` }]
    : [];
}

const rules: Record<string, () => Broken[] | Promise<Broken[]>> = {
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
  centre: async () => (await Promise.all(icons().map(leaning))).flat(),
};

export async function check() {
  const found = new Map<string, Finding>();
  for (const [rule, broken] of Object.entries(rules))
    for (const b of await broken()) found.set(`${rule} ${b.what} ${b.detail}`, { rule, ...b });
  return [...found.values()];
}
