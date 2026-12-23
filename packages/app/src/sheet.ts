export function showConfirmation(dialog: HTMLDialogElement) {
  const parent = document.querySelector<HTMLElement>(".sheet-host[open], body > .app-sheet[open]");
  showSheet(dialog);
  if (!parent) return;

  // A modal lives in the top layer. Its containing block is the viewport, even over a sheet.
  const placement = new CSSStyleSheet();
  document.adoptedStyleSheets.push(placement);
  const align = () => {
    const { top, height } = parent.getBoundingClientRect();
    const y = top + (height - dialog.offsetHeight) / 2;
    const gap = Number.parseFloat(getComputedStyle(dialog).getPropertyValue("--confirm-inset"));
    const inset = Math.round(Math.max(gap, Math.min(y, innerHeight - dialog.offsetHeight - gap)));
    placement.replaceSync(
      `.mac dialog.app-sheet.confirm-change[open]:last-of-type { top: ${inset}px; bottom: auto; margin-block: 0 }`,
    );
  };
  const resize = new ResizeObserver(align);
  resize.observe(parent);
  resize.observe(dialog);
  align();
  dialog.addEventListener("close", () => {
    resize.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== placement);
  });
}

export function showSheet(dialog: HTMLDialogElement) {
  dialog.classList.add("app-sheet");
  showDialog(dialog);
}

// A press that starts inside the dialog can be a text selection ending outside.
export function showDialog(dialog: HTMLDialogElement) {
  function outside(event: MouseEvent) {
    if (event.target !== dialog) return false;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return (
      event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom
    );
  }
  let dismiss = false;
  dialog.addEventListener("pointerdown", (event) => {
    dismiss = outside(event);
  });
  dialog.addEventListener("click", (event) => {
    if (!dismiss || !outside(event) || dialog.inert) return;
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  });
  dialog.showModal();
}
