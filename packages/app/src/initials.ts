// WebKit reports the advance, including side bearings, as the horizontal ink bounds.
// Measure once in em and keep the same cap height for narrow and wide pairs.
const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
const em = 64;
export const inkRatio = 0.82;
const measured = new Map<string, { width: number; x: number; y: number }>();

export function measure(label: string) {
  const cached = measured.get(label);
  if (cached) return cached;
  context.font = `650 ${em}px "Gatekeeper Geist", system-ui, sans-serif`;
  const { width, actualBoundingBoxAscent, actualBoundingBoxDescent } = context.measureText(label);
  const { canvas } = context;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillText(label, canvas.width / 2 - width / 2, em);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let left = canvas.width;
  let right = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (!data[i]) continue;
    const x = (i >> 2) % canvas.width;
    left = Math.min(left, x);
    right = Math.max(right, x + 1);
  }
  const bounds = {
    width: Math.max(0, right - left) / em,
    x: (canvas.width - left - right) / (2 * em),
    y:
      (actualBoundingBoxAscent -
        actualBoundingBoxDescent -
        context.measureText("H").actualBoundingBoxAscent) /
      (2 * em),
  };
  measured.set(label, bounds);
  return bounds;
}

const fit = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    const node = target as HTMLElement;
    const label = node.dataset.label ?? node.textContent;
    if (!label || !contentRect.width) continue;
    const { width, x, y } = measure(label);
    const room = node.parentElement!.getBoundingClientRect().width * inkRatio;
    const scale = Math.min(1, room / (width * Number.parseFloat(getComputedStyle(node).fontSize)));
    node.style.transform = `scaleX(${scale}) translate(${x}em, ${y}em)`;
  }
});

export class Initials extends HTMLElement {
  connectedCallback() {
    fit.observe(this);
  }
  disconnectedCallback() {
    fit.unobserve(this);
  }
}
