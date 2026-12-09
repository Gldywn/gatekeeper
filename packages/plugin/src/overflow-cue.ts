// Blank lines kept inside a comment or a value can push the rest of a statement below a capped
// box, where nothing showed it was there.

const LABEL = "SQL statement";

export interface Overflow {
  overflows: boolean;
  more: boolean;
}

// `slack` is how far short of the end the scroll may stop with the last line still in view.
export function overflowState(view: number, content: number, top: number, slack = 1): Overflow {
  const overflows = content > view;
  return { overflows, more: overflows && top + view < content - Math.max(1, slack) };
}

// The last line is in view once its glyphs are: the box's bottom padding and the line's half-leading
// may stay below, as when a line is scrolled into view, and zoom stops a scroll a fraction short.
// `clipped` is how much of the box's bottom something around it hides.
export function measure(box: HTMLElement, clipped = 0): Overflow | null {
  // A box with no size (a tab hidden at mount) would read as fitting, its end as in view.
  if (box.clientHeight === 0) return null;
  const css = getComputedStyle(box);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const slack = px(css.paddingBottom) + (px(css.lineHeight) - px(css.fontSize)) / 2 + 1;
  return overflowState(box.clientHeight - clipped, box.scrollHeight, box.scrollTop, slack);
}

// The cue hangs from `frame`, which does not scroll, so it stays on the box's visible edge.
// `onEnd` runs once, the first time the end of the content is on screen.
export function overflowCue(frame: HTMLElement, box: HTMLElement, onEnd?: () => void): () => void {
  const doc = box.ownerDocument;
  let stop: boolean | undefined;
  let ended = false;
  const place = () => {
    const state = measure(box);
    if (!state) return;
    frame.classList.toggle("more", state.more);
    // The dialog around the box scrolls too: what it clips of the box is not on screen.
    const bottom = box.getBoundingClientRect().bottom;
    const clipped = Math.max(0, bottom - (doc.defaultView?.innerHeight ?? 0));
    if (!ended && measure(box, clipped)?.more === false) {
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
  place();
  return () => {
    doc.removeEventListener("scroll", place, { capture: true });
    box.removeEventListener("blur", place);
    resize.disconnect();
  };
}
