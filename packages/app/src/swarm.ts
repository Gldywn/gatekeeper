import { escapeName } from "../../ui/src/html";
import { checkIcon } from "../../ui/src/icons";
import { AUTO_APPROVED, autoIcon } from "../../ui/src/render/auto";
import { evalNote } from "../../ui/src/render/queue";

const bolt = `<span class="charge">${autoIcon}</span>`;

// Two interlocking rows on each side feed the larger cell in the middle.
const half = Array.from({ length: 6 }, (_, index) => {
  const x = 25 + index * 14;
  const cell = (y: number) =>
    `<path transform="translate(${x} ${y})" d="M0 -8.3 7.2 -4.15V4.15L0 8.3 -7.2 4.15V-4.15Z"/>`;
  return `<g>${index % 2 ? cell(0) + cell(-25) + cell(25) : cell(-12.5) + cell(12.5)}</g>`;
}).join("");
const hive = `<span class="auto-hive" aria-hidden="true"><svg viewBox="-110 -21 220 42">
  <g>${half}</g><g transform="scale(-1 1)">${half}</g>
  <path class="socket" d="M0 -18 15.6 -9V9L0 18 -15.6 9V-9Z"/>
  <path class="core" d="M0 -14.5 12.6 -7.25V7.25L0 14.5 -12.6 7.25V-7.25Z"/>
</svg>${bolt}</span>`;

export const swarm = `<span aria-hidden="true" class="auto-signal">${hive}</span>`;
export const approved = `<span class="accepted">${autoIcon}${AUTO_APPROVED}</span><span aria-hidden="true" class="auto-signal">${checkIcon}</span>`;

export function evaluating(name: string, visible: boolean, id = "auto-evaluation") {
  const description = `<span id="${escapeName(id)}" ${visible ? 'class="sr-only"' : "hidden"}>${escapeName(evalNote(name))}</span>`;
  if (!visible) return description;
  return `${description}<span aria-hidden="true"><span class="evaluating">Evaluating…</span></span>${swarm}`;
}
