let nextPlacement = 0;

// A temporarily inactive control in the request detail does not block the rest of the app.
export function menuBlocked() {
  return !!document.querySelector("dialog[open]:not(.sheet-host), [inert]:not(#inbox *)");
}

export function menuExit(main: HTMLElement) {
  const editing = () => main.querySelector(".profile, [data-deny-input]");
  if (editing()) return;
  // General and Agents replace their contents on refresh, but keep the same dialog.
  const sheet = () => main.querySelector(".sheet-host[open]");
  const origin = sheet();
  return () => {
    if (sheet() !== origin || menuBlocked() || editing()) return false;
    // Connect an agent can return to the page that opened it.
    for (let i = 0; i < 2; i++)
      main.querySelector<HTMLButtonElement>(".flow .close, .preferences .close")?.click();
    return !sheet();
  };
}

export function showConfirmation(dialog: HTMLDialogElement) {
  const parent = [...document.querySelectorAll(".app-sheet[open]:not(.confirm-change)")].at(-1);
  showSheet(dialog);
  if (!parent) return;

  // A modal lives in the top layer. Its containing block is the viewport, even over a sheet.
  const placement = new CSSStyleSheet();
  dialog.dataset.placement = String(++nextPlacement);
  document.adoptedStyleSheets.push(placement);
  const align = () => {
    const { top, height } = parent.getBoundingClientRect();
    const h = dialog.getBoundingClientRect().height;
    const y = top + (height - h) / 2;
    const gap = Number.parseFloat(getComputedStyle(dialog).getPropertyValue("--confirm-inset"));
    const inset = Math.round(Math.max(gap, Math.min(y, innerHeight - h - gap)));
    placement.replaceSync(
      `.mac dialog.app-sheet.confirm-change[data-placement="${dialog.dataset.placement}"] { top: ${inset}px; bottom: auto; margin-block: 0 }`,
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
    if (event.detail > 1 || !dismiss || !outside(event) || dialog.inert) return;
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  });
  dialog.showModal();
}
