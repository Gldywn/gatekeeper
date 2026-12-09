// Blank lines kept inside a comment or a value can push the rest of a statement below a capped
// box, where nothing showed it was there.

const LABEL = "SQL statement";

export interface Overflow {
  overflows: boolean;
  more: boolean;
}

// The end allows a pixel of slack: zoom leaves a scroll position a fraction short of it.
export function overflowState(view: number, content: number, top: number): Overflow {
  const overflows = content > view;
  return { overflows, more: overflows && top + view < content - 1 };
}

// The cue hangs from `frame`, which does not scroll, so it stays on the box's visible edge.
// `onEnd` runs once, the first time the end of the content is in view.
export function overflowCue(frame: HTMLElement, box: HTMLElement, onEnd?: () => void): () => void {
  let was: boolean | undefined;
  let ended = false;
  const place = () => {
    const { overflows, more } = overflowState(box.clientHeight, box.scrollHeight, box.scrollTop);
    frame.classList.toggle("more", more);
    if (!more && !ended) {
      ended = true;
      onEnd?.();
    }
    if (overflows === was) return;
    was = overflows;
    frame.classList.toggle("overflows", overflows);
    // A tab stop only while there is something to scroll: its Copy button would not scroll it.
    if (overflows) {
      box.tabIndex = 0;
      box.setAttribute("role", "region");
      box.setAttribute("aria-label", LABEL);
    } else {
      for (const name of ["tabindex", "role", "aria-label"]) box.removeAttribute(name);
    }
  };
  box.addEventListener("scroll", place, { passive: true });
  // The cap follows the window's height and the lines rewrap with the width, both of which
  // resize the box itself.
  const resize = new ResizeObserver(place);
  resize.observe(box);
  place();
  return () => {
    box.removeEventListener("scroll", place);
    resize.disconnect();
  };
}
