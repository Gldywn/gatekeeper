import { type SpawnOptions, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  BROKER_HOST,
  brokerPort,
  MAX_WAIT_MS,
  PAIRING_CODE_TTL_MS,
  PAIRING_IDLE_MS,
  POLL_MS,
} from "./config.js";
import type { RequestStore } from "./store.js";

// A type alias, not an interface: the SDK's tool-result parameter carries an index
// signature that only an alias satisfies structurally.
export type ToolFailure = {
  content: { type: "text"; text: string }[];
  isError: true;
};

export function pairingUrl(): string {
  return `http://${BROKER_HOST}:${brokerPort()}/pair`;
}

// The page, never the code: the code reaches the human's eyes without passing through the
// agent or its provider. An agent told only the state debugs and retries, so this orders.
export function pairingMessage(): string {
  return `PAIRING REQUIRED. Stop and ask the human, in your reply, to open ${pairingUrl()} (it may already be open in their browser), read the 6-digit code shown there, and type it into the Gatekeeper tab in Beekeeper Studio (Tools menu). Give them only that link: never open the page or fetch it yourself. Nothing runs until they do. This is the normal unpaired state, not a fault in your call or in any code, so do not investigate it, and do not call this tool again until the human confirms they have entered the code.`;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function pairedWithin(store: RequestStore, deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    await delay(POLL_MS);
    if (store.pairedAt() !== null) {
      return true;
    }
  }
  return false;
}

// The opener is handed nothing but this server's own pairing page on loopback.
function isPairingPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return url === pairingUrl() && parsed.protocol === "http:" && parsed.hostname === BROKER_HOST;
  } catch {
    return false;
  }
}

// Over SSH a macOS or Windows opener lands on a screen the human is not looking at. Elsewhere,
// without a display, xdg-open can fall back to a terminal browser that would hang detached.
// Best effort: both read variables an MCP client may not forward to the server.
export function onDesktop(platform: string, vars: NodeJS.ProcessEnv): boolean {
  if (platform === "darwin" || platform === "win32") {
    return !vars.SSH_CONNECTION;
  }
  return Boolean(vars.DISPLAY || vars.WAYLAND_DISPLAY);
}

// Absolute where the system fixes the path: a bare name resolves through the working
// directory on Windows, which is the agent's project.
export function browserCommand(
  url: string,
  platform: string,
  vars: NodeJS.ProcessEnv,
): [string, string[]] | null {
  if (!onDesktop(platform, vars) || !isPairingPage(url)) {
    return null;
  }
  if (platform === "darwin") {
    return ["/usr/bin/open", [url]];
  }
  if (platform === "win32") {
    const root = vars.SystemRoot ?? vars.SYSTEMROOT ?? "C:\\Windows";
    return [`${root}\\System32\\rundll32.exe`, ["url.dll,FileProtocolHandler", url]];
  }
  return ["xdg-open", [url]];
}

// A browser started by the opener keeps its environment for its whole life, so it gets what a
// desktop session needs and none of the MCP server's credentials.
const LAUNCHER_VARS =
  /^(PATH|HOME|USER|LOGNAME|LANG|LC_\w+|TMPDIR|TEMP|TMP|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_\w+|KDE_SESSION_VERSION|DESKTOP_SESSION|SYSTEMROOT|WINDIR|USERPROFILE)$/i;

export function launcherEnv(vars: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(vars).filter(([name]) => LAUNCHER_VARS.test(name)));
}

export interface OpenerDeps {
  platform: string;
  vars: NodeJS.ProcessEnv;
  launch: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => { on(event: "error", listener: () => void): unknown; unref(): void };
}

const SYSTEM: OpenerDeps = { platform: process.platform, vars: process.env, launch: spawn };

// False when it may not open here, so a later broker owner can still try. True once a launch is
// attempted, even one that fails: stdio stays closed because stdout is the MCP channel, and a
// failure is silent because the tool result still carries the link.
export function openInBrowser(url: string, deps: OpenerDeps = SYSTEM): boolean {
  const command = browserCommand(url, deps.platform, deps.vars);
  if (!command) {
    return false;
  }
  try {
    const child = deps.launch(command[0], command[1], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      env: launcherEnv(deps.vars),
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
  return true;
}

// Only the broker owner knows the pairing URL is its own page: a non-owner's port can be held
// by any program, and a socket-bound broker serves no URL at all.
export function ownerOnly(
  owns: () => boolean,
  open: (url: string) => boolean,
): (url: string) => boolean {
  return (url) => owns() && open(url);
}

// Every tool is gated on this: an agent that cannot reach a human's approval queue has
// nothing useful to do, and failing on the first call is what sends the human to the page.
export function createPairingGuard(
  store: RequestStore,
  server: Server,
  openPage: (url: string) => boolean = () => false,
) {
  // URL mode is the spec's answer for a page that must not pass through the client, but
  // support is uneven, so a client that refuses it is dropped for the rest of the process.
  let urlMode = true;
  // At most one prompt per code: an agent retrying a failed tool would otherwise raise a fresh
  // one on every attempt. Keyed with the expiry, since six digits recur.
  let offeredFor: string | null = null;
  // One launch attempt per process: later codes reach the human through the link and a reload.
  let launchTried = false;

  async function elicit(): Promise<void> {
    const controller = new AbortController();
    // The code is deliberately not in the URL or the message: the point of URL mode is
    // that it never transits the client.
    const answered = server
      .elicitInput(
        {
          mode: "url",
          message:
            "Gatekeeper needs pairing before it can propose queries. Open this page to read the pairing code, then type it into the Gatekeeper tab in Beekeeper Studio.",
          elicitationId: `pair_${randomBytes(8).toString("hex")}`,
          url: pairingUrl(),
        },
        { signal: controller.signal, timeout: MAX_WAIT_MS },
      )
      .then(
        () => undefined,
        () => {
          // An abort is ours (pairing landed); anything else is a client that cannot do
          // URL mode, so stop asking it.
          if (!controller.signal.aborted) {
            urlMode = false;
          }
        },
      );
    try {
      // The elicitation's own answer is not the truth; the pairing landing is. Racing both
      // means a declined prompt does not hold the tool call open either.
      await Promise.race([pairedWithin(store, Date.now() + MAX_WAIT_MS), answered]);
    } finally {
      controller.abort();
    }
  }

  return {
    async check(): Promise<ToolFailure | null> {
      if (store.pairedAt() !== null) {
        return null;
      }
      const issued = store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS);
      const key = issued && `${issued.code}@${issued.expiresAt}`;
      // A client that advertises URL mode owns the navigation, with the human's consent: a
      // decline, a timeout or an error there never turns into a tab opened behind its back.
      if (server.getClientCapabilities()?.elicitation?.url) {
        if (key && key !== offeredFor && urlMode) {
          // Claimed before the await, so a concurrent call does not prompt a second time.
          offeredFor = key;
          await elicit();
          if (store.pairedAt() !== null) {
            return null;
          }
        }
      } else if (key && !launchTried) {
        // Spent once the opener may act, so a process that owns the broker only later still can.
        launchTried = openPage(pairingUrl());
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: {
                  code: "NOT_PAIRED",
                  message: pairingMessage(),
                  pairing_url: pairingUrl(),
                },
              },
              null,
              2,
            ),
          },
        ],
        isError: true as const,
      };
    },
  };
}
