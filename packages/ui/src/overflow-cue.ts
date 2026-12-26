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
  outer?: HTMLElement;
  bar: HTMLElement;
  note?: HTMLElement | null;
  request: { sqlPinned?: boolean };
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
  const outer = card?.outer?.getBoundingClientRect();
  const top = Math.max(0, pane?.top ?? 0, outer?.top ?? 0);
  const edge =
    card && pane
      ? Math.min(view, pane.bottom, outer?.bottom ?? view, card.bar.getBoundingClientRect().top)
      : view;
  const clipped = Math.max(0, rect.bottom - edge);
  const own = box.scrollHeight > box.clientHeight;
  const more =
    (card !== undefined || own) &&
    overflowState(box.clientHeight - clipped, box.scrollHeight, box.scrollTop, below + 1).more;
  // A restored pane position can skip the last line entirely.
  const above = pane !== undefined && rect.bottom - below - font < top - 1;
  return {
    overflows: own || more || (pane !== undefined && rect.top < top),
    pending: more || above,
    cue: more && (!pane || rect.top < edge),
  };
}

// The cue hangs from `frame`, which does not scroll, so it stays on the box's visible edge.
// `onEnd` runs once, the first time the end of the content is on screen.
export function overflowCue(
  frame: HTMLElement | null,
  box: HTMLElement,
  onEnd?: () => void,
  card?: CardView,
): () => void {
  const doc = box.ownerDocument;
  const inbox = card?.pane.closest<HTMLElement>("#inbox");
  let stop: boolean | undefined;
  let ended = false;
  const place = () => {
    let state = boxState(box, card);
    if (!state) return;
    // Keep the column on redraws, even when the pane is scrolled to show the whole SQL.
    let reflow = false;
    if (card && state.overflows && !card.request.sqlPinned) {
      card.request.sqlPinned = true;
      box.classList.add("pinned");
      reflow = true;
    }
    // A blocked or two-step card keeps its existing tab order.
    const next =
      state.overflows ||
      doc.activeElement === box ||
      Boolean(card?.request.sqlPinned && card.pane.scrollTop);
    if (frame && next !== stop) {
      stop = next;
      if (next) {
        box.tabIndex = 0;
        box.setAttribute("role", "region");
        box.setAttribute("aria-label", LABEL);
        if (!card) reflow = true;
      } else {
        for (const name of ["tabindex", "role", "aria-label"]) box.removeAttribute(name);
      }
    }
    // Making room for Copy can wrap the last line below the visible edge.
    if (reflow) {
      state = boxState(box, card);
      if (!state) return;
    }
    // Classic scrollbars take room inside the frame. Overlay scrollbars take none.
    if (frame && !card && box.offsetWidth) {
      frame.style.setProperty("--sql-gutter", `${box.offsetWidth - box.clientWidth}px`);
    }
    frame?.classList.toggle("more", state.cue);
    if (ended || inbox?.inert || inbox?.dataset.loading || doc.hidden) return;
    if (!state.pending) {
      ended = true;
      if (card?.note) box.removeAttribute("aria-describedby");
      onEnd?.();
    } else if (frame && card?.note?.hidden) {
      // Showing the note before the first visible measurement could itself hide the end.
      card.note.hidden = false;
      if (!card.note.inert) box.setAttribute("aria-describedby", card.note.id);
    }
  };
  // Captured on the document, which sees the box's own scroll and the dialog's around it.
  doc.addEventListener("scroll", place, { capture: true, passive: true });
  box.addEventListener("blur", place);
  // The cap follows the window's height and the lines rewrap with the width, both of which
  // resize the box itself.
  const resize = new ResizeObserver(place);
  resize.observe(box);
  // An overlay, a hidden tab or a conversation that loads can clear without a scroll or a resize.
  const modal = inbox ? new MutationObserver(place) : null;
  if (inbox)
    modal?.observe(inbox, { attributes: true, attributeFilter: ["inert", "data-loading"] });
  doc.addEventListener("visibilitychange", place);
  if (card) {
    resize.observe(card.pane);
    if (card.outer) {
      resize.observe(card.outer);
      // Another card above can move this statement into view without resizing it.
      const thread = card.pane.closest(".messages");
      if (thread) resize.observe(thread);
    }
    resize.observe(card.bar);
    // The table matrix and legend above the SQL arrive independently of the statement.
    if (card.bar.parentElement) resize.observe(card.bar.parentElement);
  }
  // In a conversation, the scroll finds its place after the card is drawn. The observer measures
  // it then, before the paint.
  if (!card?.outer) place();
  return () => {
    modal?.disconnect();
    doc.removeEventListener("visibilitychange", place);
    doc.removeEventListener("scroll", place, { capture: true });
    box.removeEventListener("blur", place);
    resize.disconnect();
  };
}
