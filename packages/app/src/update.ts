import logo from "../../ui/src/assets/gatekeeper-logo.svg?url";
import { externalLinkIcon, xCircleIcon } from "../../ui/src/icons";
import { relief, spinner, updateAvailable } from "./appearance";
import { confirmChange, type Message } from "./profile";
import { delay, seal } from "./readiness";
import type { Snapshot } from "./review";
import { type Running, waitForQuery } from "./service";
import { menuBlocked, showConfirmation } from "./sheet";

export const causes = {
  download: "The update couldn’t be downloaded.",
  signature: "The update couldn’t be verified.",
  install: "The update couldn’t be installed.",
} as const;

type Cause = keyof typeof causes;
type Reply = true | Running | { pending: number } | { failed: Cause };
export type Ui = {
  shell: (body: object) => Promise<unknown>;
  ask: (
    heading: Message,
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

const failed = (cause: Cause, checked = false) =>
  decorated("Update failed", causes[cause], "Try again", "Close", (dialog) => {
    if (checked) dialog.classList.add("checked");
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
      showConfirmation(dialog);
    }, delay);
    return () => {
      clearTimeout(timer);
      dialog.close();
      dialog.remove();
    };
  },
  failed,
};

const declining = (ui: Ui) =>
  ui.ask(
    "Install and restart?",
    ["Agent sessions will end.", "Pending requests will be declined."],
    "Install and restart",
  );

// Like a service restart: a running read holds it, and pending requests are declined only
// with consent. Requests that arrive during the download are caught by the native host.
export async function installUpdate(ui: Ui): Promise<void> {
  const snapshot = (await ui.shell({ action: "accesses" }).catch(() => undefined)) as
    | Snapshot
    | undefined;
  if (!snapshot) {
    if (await ui.failed("install")) return installUpdate(ui);
    return;
  }
  let confirmed = snapshot.reviews.some((r) => !r.startedAt);
  if (confirmed && !(await declining(ui))) return;
  for (;;) {
    const done = ui.updating();
    const reply = (await ui.shell({ action: "installUpdate", confirmed }).catch(() => undefined)) as
      | Reply
      | undefined;
    if (reply === true) return;
    done();
    if (reply && "pending" in reply && !confirmed) {
      if (!(await declining(ui))) return;
      confirmed = true;
      continue;
    }
    if (reply && "running" in reply) return void (await waitForQuery(reply, ui.ask));
    if (await ui.failed(reply && "failed" in reply ? reply.failed : "install"))
      return installUpdate(ui);
    return;
  }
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

async function offerUpdate(main: HTMLElement, checked = false) {
  const accepted = await decorated(
    updateAvailable,
    notes(),
    "Install and restart",
    "Later",
    (dialog) => {
      if (checked) dialog.classList.add("checked");
    },
  );
  if (!accepted) return;
  // An open modal does not inherit inert from main.
  const surface = main.querySelector<HTMLElement>(".sheet-host[open]") ?? main;
  surface.inert = true;
  try {
    await installUpdate(dom);
  } finally {
    surface.inert = false;
  }
}

// The location cannot change while the app runs, so the first answer is kept. A failed read
// is not an answer: it rejects, and the next call asks again.
export function locator(read: () => Promise<unknown>) {
  let known: boolean | undefined;
  return async () => {
    known ??= ((await read()) as { misplaced: boolean }).misplaced === true;
    return known;
  };
}

const misplacedHere = locator(() =>
  import.meta.env.MODE === "proof"
    ? Promise.resolve({ misplaced: false })
    : shell({ action: "updateState" }),
);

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

// Connect an agent hands out the relay's path, which disappears with a disk image.
export async function allowSetup(
  misplaced: () => Promise<boolean> = misplacedHere,
  explain: () => Promise<unknown> = showMisplaced,
) {
  try {
    if (!(await misplaced())) return true;
  } catch {
    // Without its location the app cannot tell whether the relay path will last.
    console.error("Could not read where Gatekeeper runs from");
    return false;
  }
  await explain();
  return false;
}

export type Screen = {
  shell: (body: object) => Promise<unknown>;
  // A dialog, an inert view or an editor with unsaved changes is on screen.
  busy: () => boolean;
  whenFree: (then: () => void) => void;
  // `cancel` tells whether it stopped the check. Otherwise the dialog stays.
  checking: (cancel: () => boolean) => (() => void) | undefined;
  offer: (checked?: boolean) => Promise<void>;
  current: () => Promise<unknown>;
  failed: (checked: boolean) => Promise<boolean>;
  misplaced: () => Promise<void>;
};

// An offer waits in the native host until the window is free, then is taken and shown once.
// A manual check runs once however often the menu is chosen while it is under way.
export function updater(screen: Screen) {
  let waiting = false;
  let checking: Promise<void> | undefined;
  let stopping: Promise<unknown> | undefined;
  function later(then: () => void) {
    if (waiting) return;
    waiting = true;
    screen.whenFree(() => {
      waiting = false;
      then();
    });
  }
  function show() {
    if (screen.busy()) return later(show);
    void screen.offer();
  }
  async function present() {
    if (screen.busy()) return later(() => void present());
    if ((await screen.shell({ action: "updateOffer" })) === true) show();
  }
  async function check(): Promise<void> {
    // The host refuses a second check until it has stopped the first.
    if (stopping) await stopping;
    const id = crypto.randomUUID();
    let hide: (() => void) | undefined;
    let deferOffer = false;
    let found = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<"cancelled">((resolve) => {
      timer = setTimeout(() => {
        deferOffer = screen.busy();
        hide = screen.checking(() => {
          // Too late to cancel: the offer to come can be an automatic one, shown only once.
          if (found) return false;
          resolve("cancelled");
          // The dialog is gone either way, and the check has its own time limit.
          stopping = screen.shell({ action: "cancelUpdate", id }).catch(() => {});
          return true;
        });
      }, delay);
    });
    const result = screen
      .shell({ action: "checkUpdate", id })
      .then(async (state) => {
        found = state === "available";
        // Keep the dialog up until the host hands over the offer.
        if (found && hide && !deferOffer)
          return (await screen.shell({ action: "updateOffer" })) === true ? "offer" : "cancelled";
        return state;
      })
      .catch(() => "failed");
    const state = await Promise.race([result, cancelled]);
    clearTimeout(timer);
    const checked = !!hide;
    hide?.();
    hide = undefined;
    if (state === "cancelled") return;
    if (state === "offer") return screen.offer(true);
    if (state === "available") return present();
    if (state === "misplaced") return screen.misplaced();
    if (state === "current") return void (await screen.current());
    if (await screen.failed(checked)) return check();
  }
  return {
    present,
    check: () =>
      (checking ??= check().finally(() => {
        checking = undefined;
      })),
  };
}

export function screen(main: HTMLElement, version: string): Screen {
  const busy = () => menuBlocked() || !!main.querySelector(".profile, [data-deny-input]");
  return {
    shell,
    busy,
    whenFree(then) {
      const timer = setInterval(() => {
        if (busy()) return;
        clearInterval(timer);
        then();
      }, 1000);
    },
    checking(cancel) {
      if (menuBlocked()) return;
      const dialog = document.createElement("dialog");
      dialog.className = "confirm-change current";
      dialog.setAttribute("aria-labelledby", "checking");
      dialog.innerHTML = `${relief}<img alt="" src="${logo}"><h2 id="checking">${spinner}Checking for updates…</h2><p></p><form method="dialog"><button>Cancel</button></form>`;
      dialog.querySelector("p")!.textContent = `Version ${version}`;
      // Escape and Cancel close the dialog by themselves, which would look like a cancellation.
      dialog.oncancel = dialog.onsubmit = (event: Event) => {
        if (!cancel()) event.preventDefault();
      };
      document.body.append(dialog);
      showConfirmation(dialog);
      return () => {
        dialog.close();
        dialog.remove();
      };
    },
    offer: (checked) => {
      main.toggleAttribute("data-update", true);
      return offerUpdate(main, checked);
    },
    current: () => {
      main.removeAttribute("data-update");
      return decorated(
        "You’re running the latest version of Gatekeeper.",
        `Version ${version}`,
        "OK",
        "",
        (dialog) => {
          dialog.classList.add("current");
          dialog.insertAdjacentHTML("afterbegin", relief);
        },
      );
    },
    failed: (checked) => failed("download", checked),
    misplaced: showMisplaced,
  };
}
