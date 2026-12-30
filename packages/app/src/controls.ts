import { escapeName } from "../../ui/src/html";
import { chevronDown, moreIcon, terminalIcon, xCircleIcon } from "../../ui/src/icons";
import type { Profile, SaveResult } from "./profile";
import { type Presented, refusal, type Trusted } from "./trust";

export type ConnectionFailure = {
  cause?:
    | "noTls"
    | "untrusted"
    | "expired"
    | "notYetValid"
    | "weakSignature"
    | "weakKey"
    | "unproven"
    | "verification"
    | "unreachable"
    | "login"
    | "database"
    | "busy"
    | "unknown";
  local?: boolean;
  // Only a test in the form learns this.
  certificate?: Presented | null;
};
export type TestResult = {
  connected: boolean;
  testId?: string;
  changeUser?: string;
  trusted?: Trusted;
  serverName?: string;
} & ConnectionFailure;

export type Route = {
  id: string;
  revision: string;
  attempt: string;
  phase: { state: string; number: number; total: number } & ConnectionFailure;
  hasOutput: boolean;
  certificate?: Presented | null;
};
type Rows = { choices: boolean[]; menu: number; valid: boolean; editId: string | null };
export const fieldErrors = {
  host: "Enter a host name or IP address without a port.",
  serverName: "Enter the exact server name or IP address.",
  port: "Enter a port from 1 to 65535.",
  ca: "Choose a CA certificate in PEM format.",
  url: "Enter a PostgreSQL URL with a user, host and database.",
  name: "Check the connection name for tabs or extra characters.",
  database: "Check the database name for tabs or extra characters.",
  user: "Check the user name for tabs or extra characters.",
  password: "Enter a shorter password.",
};
export type InvalidField = { invalid: keyof typeof fieldErrors };
export type Reply = Route | SaveResult | TestResult | InvalidField | { error: true };
// AppKit test buttons use 0 for the footer and a distinct tag for each TLS retry.
export const retryModes = { 1: "disable", 2: "require" } as const;
export type RetryMode = (typeof retryModes)[keyof typeof retryModes];
type Editor = {
  form: HTMLElement;
  session: string;
  busy?: boolean;
  editId?: string;
  read: (retry?: RetryMode, proving?: boolean) => Promise<{ fields: object } | InvalidField>;
  rows: (value: Rows) => void;
  finish: (action: string, value: Reply) => void;
};
let editor: Editor | undefined;
let previous = "";
let running = false;
let dirty = false;
let initialized = false;
const invoke = (args: object) => window.__TAURI__.core.invoke("shell", args);

function area(node: HTMLElement, kind: string) {
  const { x, y, width, height } = node.getBoundingClientRect();
  return {
    kind,
    index: Number(node.dataset.index ?? 0),
    disabled: node.matches(":disabled") || !!node.closest("[inert]"),
    rect: [x, y, width, height],
  };
}

// Only geometry travels during layout. A WebView
// button cannot submit a command draft or press any of its native controls.
export async function layout() {
  dirty = true;
  if (running) return;
  running = true;
  try {
    while (dirty) {
      dirty = false;
      if (editor && !editor.form.isConnected) {
        editor = undefined;
        await invoke({ action: "editor", areas: [] });
      }
      const current = editor;
      const form = current?.form;
      // Only the foreground sheet can lay AppKit controls over the webview.
      const surface = document.querySelector(".sheet-host[open]") ?? document;
      const nodes = surface.querySelectorAll<HTMLElement>("[data-control]");
      const areas: ReturnType<typeof area>[] = [];
      if (!document.querySelector("dialog[open]:not(.sheet-host)")) {
        const body = form?.querySelector<HTMLElement>(".formbody");
        if (body) areas.push(area(body, "mask"));
        let clipped = !!body;
        for (const node of nodes) {
          if (clipped && !body?.contains(node)) {
            areas.push({
              kind: "mask",
              rect: [0, 0, innerWidth, innerHeight],
              index: 0,
              disabled: false,
            });
            clipped = false;
          }
          if (node.getClientRects().length && getComputedStyle(node).visibility === "visible")
            areas.push(area(node, node.dataset.control!));
        }
      }
      // AppKit drops the output when a sheet or a dialog covers it. Its empty frame closes too.
      if (
        !areas.some(({ kind }) => kind === "tail") &&
        document.querySelector(".opening pre:not([hidden])")
      )
        clear();
      // The connection menu names an attempt too, empty once nothing runs. Only the bar counts here.
      const attempt = surface.querySelector<HTMLElement>(".opening")?.dataset.attempt;
      // AppKit keeps the offer its button is for, so the draft cannot name another one.
      const offer = surface.querySelector<HTMLElement>("[data-offer]")?.dataset.offer;
      const args = {
        action: "layout",
        areas,
        editId: current?.editId,
        session: current?.session,
        attempt,
        offer,
      };
      const next = JSON.stringify(args);
      if (next !== previous) {
        await invoke(args);
        previous = next;
      }
    }
  } finally {
    running = false;
  }
}

function clear() {
  for (const node of document.querySelectorAll<HTMLElement>(".opening pre")) {
    node.textContent = "";
    node.hidden = true;
    const show = node.parentElement?.querySelector<HTMLButtonElement>(".show");
    if (show) show.textContent = "Show output";
  }
}

export async function controls() {
  if (initialized) return;
  initialized = true;
  // AppKit reads a single ordinary field snapshot on a native press. This
  // function cannot submit it or observe any command text.
  Object.assign(window, {
    async connectionDraft(session: string, action: string, index = 0) {
      const current = editor;
      if (
        !current?.form.isConnected ||
        current.session !== session ||
        current.busy ||
        !current.form.querySelector(
          `[data-control="${action}"]${index ? `[data-index="${index}"]` : ":not([data-index])"}:enabled`,
        )
      )
        return null;
      current.busy = true;
      current.form.inert = true;
      const retry =
        action === "test" && (index === 1 || index === 2) ? retryModes[index] : undefined;
      const snapshot = await current.read(retry, action === "trust").catch(() => null);
      if (current !== editor || !current.form.isConnected) return null;
      if (!snapshot || "invalid" in snapshot) {
        // AppKit sends no reply for a null draft.
        current.busy = false;
        current.form.inert = false;
        current.finish(action, snapshot ?? { error: true });
        return null;
      }
      return JSON.stringify(snapshot);
    },
  });
  await window.__TAURI__.event.listen("controls", ({ payload }) => {
    const value = JSON.parse(payload);
    if (value.clear) {
      // The host erased the output, and nothing refreshes the bar of a test that already failed.
      for (const gone of document.querySelectorAll(".opening .show, .before .opening"))
        gone.remove();
      return clear();
    }
    if (value.choices) {
      if (
        editor?.form.isConnected &&
        editor.session === value.session &&
        (editor.editId ?? null) === value.editId
      )
        editor.rows(value);
      return;
    }
    const { action, result, attempt } = value;
    if (action === "output") {
      const bar = document.querySelector<HTMLElement>(".opening");
      if (!bar || bar.dataset.attempt !== attempt || document.hidden) return;
      if (result !== true) return clear();
      const output = bar.querySelector("pre")!;
      const show = bar.querySelector<HTMLButtonElement>(".show");
      if (!show) return;
      output.hidden = false;
      show.textContent = "Hide output";
    }
    if (
      editor?.form.isConnected &&
      editor.session === value.session &&
      ["save", "test", "trust"].includes(action)
    ) {
      editor.busy = false;
      editor.form.inert = false;
      if (result) editor.finish(action, result);
    }
  });
  const schedule = () =>
    void layout().catch(() => console.warn("Could not lay out the native controls."));
  window.addEventListener("resize", schedule);
  window.addEventListener("blur", clear);
  document.addEventListener("scroll", schedule, true);
  new MutationObserver(schedule).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["inert", "open", "hidden", "disabled", "data-control", "data-offer"],
  });
  schedule();
}

export async function startEditor(value: Editor) {
  editor = value;
  previous = "";
  // A press on the old native controls cannot finish once their edit ID changes.
  value.busy = true;
  try {
    await invoke({ action: "editor", editId: value.editId, session: value.session, areas: [] });
  } finally {
    value.busy = false;
  }
  await layout();
}

export function commandRows({ choices, menu }: Rows) {
  const button = (kind: string, i: number, label: string, icon: string) =>
    `<button type="button" class="plain" data-control="${kind}" data-index="${i}"><span aria-hidden="true">${icon}</span>${label}</button>`;
  return choices
    .map(
      (keep, i) => `<div class="command">
    <span>${i + 1}</span><div class="terminal" data-control="terminal" data-index="${i}">${terminalIcon}<div data-control="line" data-index="${i}"></div></div>
    <button type="button" class="choice" data-control="choice" data-index="${i}" aria-label="Command behavior">${keep ? "Keep running" : "Wait until it finishes"}${chevronDown}</button>
    <button type="button" class="plain more" data-control="menu" data-index="${i}" aria-label="Command actions" aria-expanded="${menu === i}">${moreIcon}</button>
    ${menu === i ? `<div class="command-menu">${i ? button("up", i, "Move up", "↑") : ""}${i + 1 < choices.length ? button("down", i, "Move down", "↓") : ""}${button("remove", i, "Remove", "−")}</div>` : ""}
  </div>`,
    )
    .join("");
}

type Address = Pick<Profile, "host" | "port" | "serverName">;
export function connectionError(cause: ConnectionFailure["cause"], { host, serverName }: Address) {
  switch (cause) {
    case "noTls":
      return "This server doesn’t support TLS.";
    case "untrusted":
      return "The server certificate isn’t trusted. Check the CA certificate.";
    case "verification":
      return `The server certificate doesn’t match ${serverName || host}.`;
    case "unreachable":
      return "Can’t reach the server. Check the host and port.";
    case "login":
      return "The server refused the login.";
    case "database":
      return "This database doesn’t exist. Check the name.";
    case "busy":
      return "Too many connections. Try again later.";
    default:
      return refusal(cause) ?? "Connection failed";
  }
}
export function statusText(
  { state, number, total, cause }: Route["phase"],
  { host, port, serverName }: Address,
) {
  switch (state) {
    case "running":
      return `Running command ${number} of ${total}…`;
    case "waiting":
      return `Waiting for host ${host} on port ${port}…`;
    case "checking":
      return "Checking server…";
    case "connecting":
      return "Connecting…";
    case "command":
      return `Command ${number} failed.`;
    case "taken":
      return `${host}:${port} is already in use.`;
    case "timeout":
      return connectionError("unreachable", { host, port });
    case "unsupported":
      return "This login shell isn't supported.";
    default:
      return connectionError(cause, { host, port, serverName });
  }
}

export function opening(parent: HTMLElement, route: Route, address?: Address, edit?: () => void) {
  const { phase, attempt, hasOutput } = route;
  const { state } = phase;
  const failed = !["running", "waiting", "checking", "connecting"].includes(state);
  let bar = parent.querySelector<HTMLElement>(".opening");
  const key = JSON.stringify([attempt, phase, hasOutput]);
  if (bar?.dataset.key === key) return;
  if (!bar) {
    bar = document.createElement("section");
    bar.className = "context opening";
    const header = parent.querySelector(".bar");
    if (header) header.after(bar);
    else parent.prepend(bar);
  }
  bar.dataset.attempt = attempt;
  bar.dataset.state = state;
  bar.dataset.key = key;
  const output = hasOutput
    ? '<button type="button" class="plain show" data-control="output" title="Output may contain secrets.">Show output</button>'
    : "";
  const status = address
    ? `${failed ? xCircleIcon : '<span class="spin"></span>'}<span>${escapeName(statusText(phase, address))}</span>
    ${output}
    ${failed && edit && state !== "unsupported" ? '<button type="button" class="plain edit">Edit connection</button>' : ""}
    ${failed && edit ? '<button type="button" class="plain" data-control="retry">Try again</button>' : '<button type="button" class="plain stop-setup">Cancel</button>'}`
    : output;
  bar.innerHTML = `<div role="status">${status}</div><pre data-control="tail" hidden></pre>`;
  const link = bar.querySelector<HTMLButtonElement>(".edit");
  if (link && edit) link.onclick = edit;
  return bar;
}
