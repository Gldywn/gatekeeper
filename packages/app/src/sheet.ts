// A press that starts inside the sheet can be a text selection ending outside.
export function showSheet(dialog: HTMLDialogElement) {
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
  dialog.classList.add("app-sheet");
  dialog.showModal();
}
