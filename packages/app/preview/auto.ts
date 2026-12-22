import "./auto.css";
import { checkIcon } from "../../ui/src/icons";
import { AUTO_APPROVED, autoIcon } from "../../ui/src/render/auto";
import { evalNote } from "../../ui/src/render/queue";
import { scenario } from "./fixtures";
import { delegated } from "./host";

const bolt = `<span class="charge">${autoIcon}</span>`;
const discharge = `<svg viewBox="0 0 124 18" fill="none" stroke-linejoin="round" stroke-linecap="round">
  <path d="M1 9H32L45 6L42 9L62 8L78 3L73 8L87 7L97 9H123" stroke="currentColor" stroke-width="2.4" opacity=".55"/>
  <path d="M9 9H30L48 5L43 9L63 8L78 3L73 8L87 7L98 9H120" stroke="#e0ffff" stroke-width="1.2"/>
  <path d="M50 9L63 12L60 10L78 14M78 4L90 2M91 8L104 6" stroke="currentColor" stroke-width=".9"/>
</svg>`;
const edge = `<span class="current-edge"><span class="surge">${discharge}</span></span>`;
const circuit = `<span class="circuit" aria-hidden="true">${edge}${edge}</span>`;

// Two interlocking rows on each side feed the larger cell in the middle.
const half = Array.from({ length: 6 }, (_, index) => {
  const x = 25 + index * 14;
  const cell = (y: number) =>
    `<path transform="translate(${x} ${y})" d="M0 -8.3 7.2 -4.15V4.15L0 8.3 -7.2 4.15V-4.15Z"/>`;
  return `<g style="--step:${index}">${index % 2 ? cell(0) + cell(-25) + cell(25) : cell(-12.5) + cell(12.5)}</g>`;
}).join("");
const hive = `<span class="auto-hive" aria-hidden="true"><svg viewBox="-110 -21 220 42">
  <g>${half}</g><g transform="scale(-1 1)">${half}</g>
  <path class="socket" d="M0 -18 15.6 -9V9L0 18 -15.6 9V-9Z"/>
  <path class="core" d="M0 -14.5 12.6 -7.25V7.25L0 14.5 -12.6 7.25V-7.25Z"/>
</svg>${bolt}</span>`;

export function preview() {
  const arc = scenario.direction === "arc";
  let visible: string | undefined;
  document.body.dataset.direction = scenario.direction;
  document.body.classList.toggle("still", scenario.still);
  function paint() {
    const on = document.querySelector("#instant")?.ariaChecked === "true";
    for (const dot of document.querySelectorAll(".pend .ix-dot")) {
      dot.classList.toggle("eval", on && !!dot.nextElementSibling?.matches(".ready"));
    }
    const card = document.querySelector<HTMLElement>("#queue .card");
    const note = card?.querySelector<HTMLElement>('.cs-auto[role="status"]');
    if (!card || !note) return;
    const active = note.querySelector(".checking-read");
    const id = card.dataset.card;
    const running = card.classList.contains("running");
    const beat =
      id && delegated.has(id) && running
        ? "approved"
        : on && active?.classList.contains("ready")
          ? "judging"
          : on && !active && !running && visible === id && note.querySelector(".source")
            ? "review"
            : "";
    if ((card.dataset.beat ?? "") === beat) return;
    card.dataset.beat = beat;
    note.querySelector(".auto-signal")?.remove();
    card.querySelector(".circuit")?.remove();
    if (active) {
      const source = note.querySelector(".source")!;
      source.ariaHidden = String(on);
      const model = source.textContent!.trim();
      active.querySelector(".sr-only")!.textContent = on ? evalNote(model) : "Checking…";
    }
    if (!beat) {
      visible = undefined;
      return;
    }
    if (beat === "judging") visible = id;
    if (arc && visible === id) card.querySelector(".sql")!.insertAdjacentHTML("beforeend", circuit);
    if (beat === "approved") {
      note.lastElementChild?.remove();
      note.insertAdjacentHTML(
        "beforeend",
        `<span class="accepted">${autoIcon}${AUTO_APPROVED}</span>`,
      );
    }
    const mark = beat === "approved" ? checkIcon : arc ? bolt : hive;
    note.insertAdjacentHTML(
      "beforeend",
      `<span aria-hidden="true" class="auto-signal">${mark}</span>`,
    );
  }
  // The existing reveal delay also gates Auto mode, including with reduced motion.
  document.addEventListener("animationend", (event) => {
    const el = event.target;
    if (event.animationName === "late" && el instanceof Element && el.matches(".checking-read")) {
      el.classList.add("ready");
      paint();
    }
  });
  // Preview only. The real window replaces cards, rows and individual model findings independently.
  new MutationObserver((changes) => {
    if (
      changes.some(
        (change) =>
          change.type === "attributes" ||
          change.addedNodes[0] instanceof Element ||
          change.removedNodes[0] instanceof Element,
      )
    )
      paint();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributeFilter: ["aria-checked"],
  });
  for (const el of document.querySelectorAll(".checking-read")) {
    if (el.getAnimations().length === 0) el.classList.add("ready");
  }
  paint();
}
