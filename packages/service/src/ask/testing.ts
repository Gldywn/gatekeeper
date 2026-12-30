// What the tests of Ask share: a service with a stand-in for the agent, and a person who decides.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, expect, vi } from "vitest";
import { lines } from "../private.js";
import type { Profile } from "../queue.js";
import { startAppService } from "../service.js";
import * as sockets from "../socket.js";
import * as requests from "../store/requests.js";
import type { Message } from "./store.js";

const { privateKey } = generateKeyPairSync("ed25519");
export const askKey = randomBytes(32);
const installationId = randomUUID();
export const standIn = (name: string) =>
  fileURLToPath(new URL(`../../evals/agents/fake-${name}.mjs`, import.meta.url));
export const billing = {
  name: "Billing",
  profileId: "a",
  destinationRevision: "1",
  schemaAccess: true,
};
export const target = { profileId: "a", destinationRevision: "1" };
export const agent = { harness: "codex-cli", project: "Codex CLI in Ask" };
export const claude = { harness: "claude", project: "Claude Code in Ask" };
export const marker = "only-in-the-private-row";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  vi.restoreAllMocks();
});

export const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
export async function until<T>(
  read: () => T | Promise<T>,
  what = "a change",
  ms = 8000,
): Promise<Exclude<T, undefined | null | false | 0>> {
  for (const end = performance.now() + ms; performance.now() < end; ) {
    const value = await read();
    if (value) return value as Exclude<T, undefined | null | false | 0>;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error(`Waited too long for ${what}.`);
}

export type App = Awaited<ReturnType<typeof boot>>;
export async function boot(
  dir: string,
  agents = {},
  profiles: Profile[] = [billing],
  key = askKey,
) {
  const [control, peer] = duplexPair();
  const launch = { installationId, launchNonce: randomUUID(), childGeneration: randomUUID() };
  const sweep = vi.spyOn(requests, "sweep");
  // Another test covers the relay's socket. Without it this file runs where none is allowed.
  const listen = vi
    .spyOn(sockets, "listenSocket")
    .mockResolvedValue({ close: async () => {} } as never);
  const app = await startAppService({
    stateDir: dir,
    socketDir: dir,
    key: privateKey,
    askKey: key,
    version: "1.0.0",
    control,
    launch,
  });
  const [ctx] = sweep.mock.calls[0];
  sweep.mockRestore();
  listen.mockRestore();
  cleanup.push(app.close);
  const replies = lines(peer);
  const told: string[] = [];
  let ownerLease: string | undefined;
  let turn = Promise.resolve<unknown>(undefined);
  function send(input: object) {
    const answer = turn.then(async () => {
      peer.write(`${JSON.stringify({ input, owner: launch, ownerLease })}\n`);
      let line = (await replies.next()).value!;
      for (; line.startsWith('{"changed"'); line = (await replies.next()).value!) told.push(line);
      const reply = JSON.parse(line);
      if (reply?.ownerLease) ownerLease = reply.ownerLease;
      return reply;
    });
    turn = answer.catch(() => {});
    return answer;
  }
  await send({ command: "attach", profiles, agents });
  const ask = (input: object) => send({ command: "ask", input });
  return { ...app, ctx, control, send, ask, told };
}

export function folder() {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ask-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Who = { harness: string; project: string; path?: string };
/** Gives the service the stand-ins, as the host does after it has looked for the agents. */
export async function discover(app: App, fake = "good", who: Who = agent, home = folder()) {
  const log = join(folder(), "agent.log");
  fs.writeFileSync(log, "");
  await app.ask({
    action: "agents",
    paths: {
      "codex-cli": standIn("codex"),
      claude: who.harness === "claude" ? (who.path ?? standIn("claude")) : null,
    },
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      SECRET: marker,
      // Never the person's own: the adapter of Claude reads the settings there.
      HOME: home,
      FAKE: fake,
      FAKE_LOG: log,
    },
    guard: [],
  });
  const notes = () =>
    fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { log, notes, starts: () => notes().filter(({ pid }) => pid).length };
}

/** One conversation with the stand-in, in the place of the window and the host. */
export async function talk(
  app: App,
  fake = "good",
  share = true,
  access?: { registrationId: string },
  who: Who = agent,
  home = folder(),
) {
  const { log, notes } = await discover(app, fake, who, home);
  const { registrationId } =
    access ??
    (await app.send({
      command: "registerAsk",
      agent: { harness: who.harness, project: who.project },
    }));
  const conversationId = randomUUID();
  const grant = { command: "grantAsk", ...target, registrationId, conversationId };
  const open = () => app.ask({ action: "open", conversationId });
  const messages = async () => (await open())?.messages as Message[];
  // One Send: the access, then the question.
  async function send(text: string) {
    const { generation } = await app.send({ ...grant, share });
    return app.ask({ action: "send", conversationId, registrationId, generation, text });
  }
  /** The reply that ended last, once `count` have. */
  const replied = async (count = 1) =>
    until(async () => {
      const ended = (await messages()).filter(({ end }) => end);
      return ended.length >= count ? ended.at(-1) : undefined;
    }, `reply ${count}`);
  async function say(text: string) {
    const count = ((await messages()) ?? []).filter(({ end }) => end).length;
    expect(await send(text)).toEqual({});
    return replied(count + 1);
  }
  const prompts = () => notes().flatMap(({ prompt }) => prompt ?? []) as string[];
  const cards = (list: Message[]) =>
    list.flatMap(({ parts }) => parts!.flatMap((p) => ("request" in p ? [p.request] : [])));
  return {
    conversationId,
    registrationId,
    grant,
    log,
    notes,
    prompts,
    open,
    messages,
    send,
    replied,
    say,
    cards: async () => cards(await messages()),
    pid: () =>
      (notes()
        .filter((note) => note.pid)
        .at(-1)?.pid ?? 0) as number,
  };
}

export const words = (message: { parts: Message["parts"] }) =>
  message.parts!.flatMap((part) => ("text" in part ? [part.text] : [])).join("");

/** Takes every open request, and returns what decides each. */
export async function claims(app: App) {
  const held = new Map<string, Awaited<ReturnType<typeof hold>>>();
  async function hold(row: Record<string, unknown>) {
    const { requestId, leaseId, sql, registrationId, generation } = row;
    const action = { requestId, leaseId, sql, registrationId, generation, ...target };
    const act = (more: object) =>
      app.send({ command: "review", action: { ...action, source: "human", ...more } });
    const approve = async () => {
      const { bound } = await act({ kind: "approve" });
      const { withheld } = await act({ ...bound, kind: "dispatch" });
      return { bound, withheld } as { bound: object; withheld: boolean };
    };
    const settle = async (
      { bound, withheld }: Awaited<ReturnType<typeof approve>>,
      outcome?: object,
    ) => {
      const shown = {
        status: "approved",
        rows: [[marker]],
        fields: [{ name: "v", typeOid: 25 }],
        rowCount: 1,
        truncated: false,
      };
      const hidden = { status: "approved", sentCount: 1, rowCount: 1, truncated: false };
      const archive = randomBytes(60).toString("base64");
      const done = { ...bound, kind: "resolve", archive };
      expect(await act({ ...done, outcome: outcome ?? (withheld ? hidden : shown) })).toEqual({});
    };
    return {
      approve,
      settle,
      run: async (outcome?: object) => settle(await approve(), outcome),
      refuse: (reason?: string) => act({ kind: "reject", reason }),
    };
  }
  for (;;) {
    const row = await app.send({ command: "claim", ...target });
    if (!row) return held;
    held.set(row.requestId, await hold(row));
  }
}
// Long enough for a second reply to start, if anything would start one.
export const quiet = () => new Promise((done) => setTimeout(done, 250));
