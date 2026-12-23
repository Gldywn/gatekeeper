// Sheets live inside main. Dialogs above them are appended to the body.
// A scripted click ignores the implicit inertness of the lower layers.
export function front<T extends HTMLElement = HTMLElement>(selector: string) {
  const modal = [...document.querySelectorAll("dialog[open]")].at(-1) ?? null;
  return [...document.querySelectorAll<T>(selector)].find(
    (node) => node.closest("dialog") === modal,
  );
}

export function control(selector: string) {
  const node = front(selector);
  if (!node || node.matches(":disabled") || node.closest("[inert]")) return;
  if (node.matches(".cell .plain")) node.focus();
  const { left, top, width, height } = node.getBoundingClientRect();
  if (node.contains(document.elementFromPoint(left + width / 2, top + height / 2))) return node;
  // Only the explicit scroll step may unlock approval.
  if (!node.matches("[data-approve]")) node.scrollIntoView({ block: "nearest", inline: "nearest" });
}
