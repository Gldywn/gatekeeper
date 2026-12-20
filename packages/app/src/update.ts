import { externalLinkIcon, xCircleIcon } from "../../plugin/src/icons";
import { relief } from "./appearance";
import { confirmChange } from "./profile";
import { delay, seal } from "./readiness";
import type { Snapshot } from "./review";
import { waitForQuery } from "./service";

export const causes = {
  download: "The update couldn’t be downloaded.",
  signature: "The update couldn’t be verified.",
  install: "The update couldn’t be installed.",
} as const;

type Cause = keyof typeof causes;
type Reply = true | { running: string } | { failed: Cause };
export type Ui = {
  shell: (body: object) => Promise<unknown>;
  ask: (
    heading: string,
    body: string | readonly string[],
    action: string,
    cancel?: string,
  ) => Promise<boolean>;
  // Shows the install in progress until the returned function hides it.
  updating: () => () => void;
  // Resolves true when the person tries again.
  failed: (cause: Cause) => Promise<boolean>;
};

const shell = (body: object) => window.__TAURI__.core.invoke("shell", body);

function lines(parts: readonly string[]) {
  const body = document.createDocumentFragment();
  const text = document.createElement("p");
  parts.forEach((part, index) => {
    if (index) text.append(document.createElement("br"));
    text.append(part);
  });
  body.append(text);
  return body;
}

function decorated(
  heading: string,
  body: string | DocumentFragment,
  action: string,
  cancel: string,
  decorate: (dialog: HTMLDialogElement) => void,
) {
  const answer = confirmChange(heading, body, action, cancel);
  decorate(document.querySelector<HTMLDialogElement>("body > dialog.confirm-change:last-of-type")!);
  return answer;
}

const failed = (cause: Cause) =>
  decorated("Update failed", causes[cause], "Try again", "Close", (dialog) => {
    const title = dialog.querySelector("h2")!;
    title.classList.add("failed");
    title.insertAdjacentHTML("afterbegin", xCircleIcon);
  });

const dom: Ui = {
  shell,
  ask: (heading, body, action, cancel) =>
    confirmChange(heading, typeof body === "string" ? body : lines(body), action, cancel),
  updating() {
    const dialog = document.createElement("dialog");
    dialog.className = "confirm-change updating";
    dialog.setAttribute("aria-labelledby", "updating");
    dialog.innerHTML = `${seal()}<h2 id="updating" role="status">Updating Gatekeeper…</h2>`;
    dialog.querySelector("svg")!.setAttribute("aria-hidden", "true");
    dialog.oncancel = (event) => event.preventDefault();
    // Like the readiness shield: a quick update goes straight to the relaunch.
    const timer = setTimeout(() => {
      document.body.append(dialog);
      dialog.showModal();
    }, delay);
    return () => {
      clearTimeout(timer);
      dialog.remove();
    };
  },
  failed,
};

// Like a service restart: pending requests are declined, and a running read holds it.
export async function installUpdate(ui: Ui): Promise<void> {
  const { reviews } = (await ui.shell({ action: "accesses" })) as Snapshot;
  if (
    reviews.some((r) => !r.startedAt) &&
    !(await ui.ask(
      "Install and restart?",
      ["Agent sessions will end.", "Pending requests will be declined."],
      "Install and restart",
    ))
  )
    return;
  const done = ui.updating();
  const reply = (await ui.shell({ action: "installUpdate" }).catch(() => undefined)) as
    | Reply
    | undefined;
  if (reply === true) return;
  done();
  if (reply && "running" in reply) return void (await waitForQuery(reply.running, ui.ask));
  if (await ui.failed(reply && "failed" in reply ? reply.failed : "install"))
    return installUpdate(ui);
}

function notes() {
  const body = document.createDocumentFragment();
  const text = document.createElement("p");
  text.textContent = "Gatekeeper and its service will restart. You may need to reopen your agents.";
  const link = document.createElement("a");
  link.className = "notes";
  link.href = "https://github.com/Gldywn/gatekeeper/releases";
  link.innerHTML = `Release notes${externalLinkIcon}`;
  link.onclick = (event) => {
    event.preventDefault();
    void shell({ action: "releaseNotes" }).catch(() =>
      console.error("Could not open release notes"),
    );
  };
  body.append(text, link);
  return body;
}

export async function offerUpdate(main: HTMLElement) {
  if (!(await confirmChange("An update is available.", notes(), "Install and restart", "Later")))
    return;
  main.inert = true;
  try {
    await installUpdate(dom);
  } finally {
    main.inert = false;
  }
}

let misplaced = false;

// Set once at launch: the app cannot move while it runs.
export const runsMisplaced = () => misplaced;

const move = `<div class="move" aria-hidden="true"><svg class="arrow" viewBox="0 0 36 22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11H32M24 3L32 11 24 19"/></svg><svg class="folder" viewBox="0 0 68 56"><defs><linearGradient id="applications-back" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#ace4ff"/><stop offset="1" stop-color="#4a9fda"/></linearGradient><linearGradient id="applications-front" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#88d1ff"/><stop offset="1" stop-color="#469ce4"/></linearGradient></defs><path d="M1 46V10Q1 4 7 4H21C25 4 26 9 30 9H61Q67 9 67 15V46Q67 52 61 52H7Q1 52 1 46" fill="url(#applications-back)"/><rect x="1" y="13" width="66" height="39" rx="6" fill="url(#applications-front)"/><path d="M1 20Q1 13 7 13H61Q67 13 67 20" fill="none" stroke="#e1f3ff" stroke-opacity=".62"/><path d="M25 42 36 23M32 23 43 42M22 37H46" fill="none" stroke="#23537c" stroke-width="3" stroke-linecap="round"/></svg></div>`;

export async function showMisplaced() {
  const quit = await decorated(
    "Finish installing Gatekeeper",
    "Quit Gatekeeper, then drag it to Applications and open it there.",
    "Quit",
    "Cancel",
    (dialog) => {
      dialog.classList.add("location");
      dialog.insertAdjacentHTML("afterbegin", relief);
      const icon = dialog.querySelector("img")!;
      icon.insertAdjacentHTML("beforebegin", move);
      dialog.querySelector(".move")!.prepend(icon);
    },
  );
  if (quit) await shell({ action: "quit" });
}

// Check for Updates… is the only check that answers when nothing is new.
export async function checkForUpdates(main: HTMLElement, version: string): Promise<void> {
  const state = await shell({ action: "checkUpdate" }).catch(() => "failed");
  if (state === "available") return offerUpdate(main);
  if (state === "misplaced") return showMisplaced();
  if (state === "current") {
    await decorated(
      "You’re running the latest version of Gatekeeper.",
      `Version ${version}`,
      "OK",
      "",
      (dialog) => {
        dialog.classList.add("current");
        dialog.insertAdjacentHTML("afterbegin", relief);
      },
    );
    return;
  }
  if (await failed("download")) return checkForUpdates(main, version);
}

export async function updateAtLaunch(main: HTMLElement) {
  const state = (await shell({ action: "update" })) as { available: boolean; misplaced: boolean };
  misplaced = state.misplaced;
  if (state.available && !misplaced) await offerUpdate(main);
}
