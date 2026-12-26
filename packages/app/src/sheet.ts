import { finishSignals, liftShade, signal } from "./motion";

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

export function showSheet(dialog: HTMLDialogElement, anchor?: Element | null) {
  finishSignals();
  const below = [...document.querySelectorAll("dialog.app-sheet[open]")];
  if (!below.length && anchor) below.push(anchor);
  const parent = below.at(-1);
  // Returning from another screen reuses the dialog and its dismissal handlers.
  if (dialog.classList.contains("app-sheet")) dialog.showModal();
  else {
    dialog.classList.add("app-sheet");
    showDialog(dialog);
  }
  signal(dialog, "edge");
  if (!parent) {
    dialog.addEventListener("close", liftShade, { once: true });
    return;
  }

  // A modal lives in the top layer. Its containing block is the viewport, even over a sheet.
  const placement = new CSSStyleSheet();
  const id = String(++nextPlacement);
  dialog.dataset.placement = id;
  document.adoptedStyleSheets.push(placement);
  let center = innerHeight / 2;
  const align = () => {
    const { top, height } = parent.getBoundingClientRect();
    // The request underneath Quit can expire. Keep the buttons where they were.
    if (height) center = top + height / 2;
    const h = dialog.getBoundingClientRect().height;
    const y = center - h / 2;
    const gap = Number.parseFloat(getComputedStyle(dialog).getPropertyValue("--confirm-inset"));
    const inset = Math.round(Math.max(gap, Math.min(y, innerHeight - h - gap)));
    placement.replaceSync(
      `.mac dialog.app-sheet[data-placement="${id}"] { top: ${inset}px; bottom: auto; margin-block: 0 }`,
    );
  };
  const resize = new ResizeObserver(align);
  // A grandparent's resize can move the parent without changing its size.
  for (const sheet of below) resize.observe(sheet);
  resize.observe(dialog);
  window.addEventListener("resize", align);
  align();
  dialog.addEventListener(
    "close",
    () => {
      resize.disconnect();
      window.removeEventListener("resize", align);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== placement);
      if (dialog.dataset.placement === id) delete dialog.dataset.placement;
    },
    { once: true },
  );
}

export { showSheet as showConfirmation };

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
