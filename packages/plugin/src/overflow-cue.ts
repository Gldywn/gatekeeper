import { chevronDown } from "./icons";

const LABEL = "SQL statement";
export const SCROLL_NOTE = "Scroll to the end of the statement to run it.";
export const SQL_MORE = `<span class="sql-more" aria-hidden="true">${chevronDown}More below</span>`;

export interface Overflow {
  overflows: boolean;
  more: boolean;
}

// `slack` is how far short of the end the scroll may stop with the last line still in view.
export function overflowState(view: number, content: number, top: number, slack = 1): Overflow {
  const overflows = content > view;
  return { overflows, more: overflows && top + view < content - Math.max(1, slack) };
}

interface CardView {
  pane: HTMLElement;
  bar: HTMLElement;
}

// The card scrolls as one pane. Even an uncapped SQL block can end behind its sticky actions.
export function boxState(box: HTMLElement, card?: CardView) {
  // A box with no size (a tab hidden at mount) would read as fitting, its end as in view.
  if (!box.clientHeight) return null;
  const css = getComputedStyle(box);
  const px = (value: string) => Number.parseFloat(value) || 0;
  // The glyphs count. Padding and half-leading may stay below, and zoom can stop a pixel short.
  const font = px(css.fontSize);
  const below = px(css.paddingBottom) + (px(css.lineHeight) - font) / 2;
  const view = box.ownerDocument.defaultView?.innerHeight ?? 0;
  const rect = box.getBoundingClientRect();
  const pane = card?.pane.getBoundingClientRect();
  const edge =
    card && pane ? Math.min(view, pane.bottom, card.bar.getBoundingClientRect().top) : view;
  const clipped = Math.max(0, rect.bottom - edge);
  const own = box.scrollHeight > box.clientHeight;
  const more =
    (card !== undefined || own) &&
    overflowState(box.clientHeight - clipped, box.scrollHeight, box.scrollTop, below + 1).more;
  // A restored pane position can skip the last line entirely.
  const above = pane !== undefined && rect.bottom - below - font < pane.top - 1;
  return {
    overflows: own || more || (pane !== undefined && rect.top < pane.top),
    pending: more || above,
    cue: more && (!pane || rect.top < edge),
  };
}

// The cue hangs from `frame`, which does not scroll, so it stays on the box's visible edge.
// `onEnd` runs once, the first time the end of the content is on screen.
export function overflowCue(
  frame: HTMLElement,
  box: HTMLElement,
  onEnd?: () => void,
  card?: CardView,
): () => void {
  const doc = box.ownerDocument;
  const inbox = card?.pane.closest<HTMLElement>("#inbox");
  let stop: boolean | undefined;
  let ended = false;
  const place = () => {
    const state = boxState(box, card);
    if (!state) return;
    // Classic scrollbars take room inside the frame. Overlay scrollbars take none.
    if (!card && box.offsetWidth) {
      frame.style.setProperty("--sql-gutter", `${box.offsetWidth - box.clientWidth}px`);
    }
    frame.classList.toggle("more", state.cue);
    if (!state.pending && !ended && !inbox?.inert && !doc.hidden) {
      ended = true;
      onEnd?.();
    }
    // A tab stop while there is something to scroll (its Copy button would not scroll it), and
    // while it holds the focus, which would otherwise fall out of the dialog.
    const next = state.overflows || doc.activeElement === box;
    if (next === stop) return;
    stop = next;
    if (next) {
      box.tabIndex = 0;
      box.setAttribute("role", "region");
      box.setAttribute("aria-label", LABEL);
    } else {
      for (const name of ["tabindex", "role", "aria-label"]) box.removeAttribute(name);
    }
  };
  // Captured on the document, which sees the box's own scroll and the dialog's around it.
  doc.addEventListener("scroll", place, { capture: true, passive: true });
  box.addEventListener("blur", place);
  // The cap follows the window's height and the lines rewrap with the width, both of which
  // resize the box itself.
  const resize = new ResizeObserver(place);
  resize.observe(box);
  // An overlay or a hidden tab can clear without a scroll or a resize.
  const modal = inbox ? new MutationObserver(place) : null;
  if (inbox) modal?.observe(inbox, { attributes: true, attributeFilter: ["inert"] });
  doc.addEventListener("visibilitychange", place);
  if (card) {
    resize.observe(card.pane);
    resize.observe(card.bar);
    // The table matrix and legend above the SQL arrive independently of the statement.
    if (card.bar.parentElement) resize.observe(card.bar.parentElement);
  }
  place();
  return () => {
    modal?.disconnect();
    doc.removeEventListener("visibilitychange", place);
    doc.removeEventListener("scroll", place, { capture: true });
    box.removeEventListener("blur", place);
    resize.disconnect();
  };
}
