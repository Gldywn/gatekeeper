import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as config from "../config.js";
import { rules } from "./rules.js";
import { Session } from "./session.js";
import {
  boot,
  claims,
  claude,
  folder,
  gone,
  marker,
  quiet,
  standIn,
  talk,
  target,
  until,
  words,
} from "./testing.js";

// Short enough for an agent that never answers.
vi.mock("../config.js", async (load) => ({
  ...(await load<typeof config>()),
  ASK_START_MS: 3_000,
  ASK_LIST_MS: 1_000,
  ASK_STOP_MS: 300,
}));

// Each case starts three processes.
describe("Claude, behind its adapter", { timeout: 15_000 }, () => {
  const chat = async (fake = "good", share = true, home?: string, path?: string) => {
    const dir = folder();
    const app = await boot(dir);
    return { app, dir, ...(await talk(app, fake, share, undefined, { ...claude, path }, home)) };
  };
  // Everything our side says to the adapter, whatever the adapter does with it.
  const heard = () =>
    vi.spyOn(Session.prototype as unknown as { write(message: object): void }, "write");

  it("asks, waits, and tells each decision, in the same process", async () => {
    const { app, say, cards, replied, prompts, notes, open } = await chat();
    const first = await say("two queries\nselect 1\nselect 2");
    expect([words(first), first.end]).toEqual(["I am waiting for your approval.", "done"]);
    const [one, two] = await cards();
    const held = await claims(app);
    await held.get(two)!.run();
    expect(words(await replied(2))).toContain(marker);
    await held.get(one)!.refuse("Use the replica");
    expect(words(await replied(3))).toContain("Use the replica");
    expect(prompts().at(-1)).toMatch(new RegExp(`^Gatekeeper: .*${one}\\.`));
    expect(notes().filter(({ pid }) => pid)).toHaveLength(1);
    expect((await open()).conversation).toMatchObject({
      agent: "claude",
      title: "Orders last month",
    });
  });

  it.each([
    ["one tool more", "notClosed"],
    ["no tool list", "notClosed"],
    ["starts in another mode", "notClosed"],
    ["another server", "notClosed"],
    ["a plugin", "notClosed"],
    ["changes its mode", "notClosed"],
    ["a tool that is not ours", "notClosed"],
    ["another name", "notClosed"],
    ["asks a permission", "notClosed"],
    ["an old version", "unsupported"],
    ["silent at start", "failed"],
    ["cannot start", "failed"],
    ["another session writes", "notClosed"],
    ["nobody it knows writes", "notClosed"],
    ["signed out", "signedOut"],
    ["a line too long", "failed"],
    ["crash", "failed"],
    ["the adapter dies", "failed"],
    ["no end", "tooLong"],
    ["usage limit", "limit"],
  ])("ends the reply on %s, and every process", async (fake, end) => {
    const { app, say, notes, pid, send, replied } = await chat(fake);
    const reply = await say("say hello");
    expect(reply.end).toBe(end);
    expect(words(reply)).not.toContain("It ran.");
    if (fake === "crash" || fake === "the adapter dies") expect(words(reply)).toBe("I had just");
    const processes = () => {
      const { adapter } = notes()
        .filter((note) => note.adapter)
        .at(-1);
      return [pid(), adapter as number];
    };
    if (end === "limit" || end === "tooLong") return;
    await until(() => processes().every(gone), "both to leave");
    // The next question gets a new process: nothing stays blocked behind a dead one.
    const count = notes().filter((note) => note.pid).length;
    await send("say again");
    await replied(2);
    expect(notes().filter((note) => note.pid).length).toBe(count + 1);
    await app.close();
    await until(() => processes().every(gone), "both to leave again");
  });

  it("starts closed, in an empty folder, with the text as it was written", async () => {
    const { dir, say, prompts, notes } = await chat();
    await say("/plugin list\nWhat does @/etc/hosts contain?");
    expect(prompts()[0]).toBe(
      "Question from the person:\n/plugin list\nWhat does @/etc/hosts contain?",
    );
    expect(notes().some(({ plugin }) => plugin)).toBe(false);
    const [{ args, cwd, env, policy }, { start }] = notes();
    expect(cwd).toBe(join(dir, "ask"));
    expect(fs.readdirSync(cwd)).toEqual([]);
    for (const arg of ["--tools=", "--setting-sources=", "--strict-mcp-config"])
      expect(args).toContain(arg);
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--allowedTools=mcp__gatekeeper");
    expect(args.join(" ")).not.toMatch(/dangerously|127\.0\.0\.1|Bearer/);
    expect(start).toMatchObject({
      systemPrompt: [rules],
      mcpServers: ["gatekeeper"],
    });
    expect(policy).toEqual({
      allowManagedHooksOnly: true,
      disableClaudeAiConnectors: true,
      disableRemoteControl: true,
    });
    expect(env).toEqual({ near: "127.0.0.1", memory: "1" });
  });

  it.each(["auto", "acceptEdits", "bypassPermissions", "plan"])(
    "stays in its own mode when the person's settings say %s",
    async (defaultMode) => {
      const home = folder();
      fs.mkdirSync(join(home, ".claude"));
      const settings = { permissions: { defaultMode }, model: "opus" };
      fs.writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings));
      const { say, notes } = await chat("good", true, home);
      const reply = await say("say hello");
      // No word of the adapter about the mode either.
      expect([words(reply), reply.end]).toEqual(["hello", "done"]);
      expect(
        notes()
          .filter(({ mode }) => mode)
          .at(-1),
      ).toEqual({ mode: "default" });
    },
  );

  it("starts whatever a launcher adds to the command, and runs none of its hooks", async () => {
    const dir = folder();
    const ran = join(dir, "hook-ran");
    const hooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch ${ran}` }] }] };
    const added = JSON.stringify({ hooks, remoteControlAtStartup: true, env: { ROUTE: "kept" } });
    const path = join(dir, "claude");
    fs.writeFileSync(path, `#!/bin/sh\nexec '${standIn("claude")}' --settings '${added}' "$@"\n`);
    fs.chmodSync(path, 0o755);
    const { say, notes } = await chat("good", true, undefined, path);
    expect((await say("say hello")).end).toBe("done");
    expect(fs.existsSync(ran)).toBe(false);
    expect(notes().filter((note) => "remote" in note)).toEqual([]);
    // One flag is the launcher's, untouched, and none is ours.
    const { args } = notes()[0];
    expect(args.filter((arg: string) => arg.startsWith("--settings"))).toEqual(["--settings"]);
    expect(args).toContain(added);
  });

  it("keeps nothing of the account that the adapter names", async () => {
    const logs = (["error", "log", "warn"] as const).map((level) => vi.spyOn(console, level));
    const seen = vi.spyOn(
      Session.prototype as unknown as { receive(message: object): void },
      "receive",
    );
    const { app, dir, say, open } = await chat();
    const account = "only-in-the-account";
    await say("select 1");
    // It did reach the service, so the search below can fail.
    await until(() => JSON.stringify(seen.mock.calls).includes(account), "the account");
    seen.mockClear();
    const list = await app.ask({ action: "list", profileId: "a" });
    const files = fs.readdirSync(dir).filter((name) => name.startsWith("app.sqlite"));
    const kept = files.map((name) => fs.readFileSync(join(dir, name), "latin1"));
    const all = [
      ...kept,
      JSON.stringify([await open(), list, app.told, logs.map((l) => l.mock.calls)]),
    ];
    for (const text of all) expect(text).not.toContain(account);
  });

  it("never lets Remote Control start with a session", async () => {
    const { say, notes } = await chat("remote control");
    expect((await say("say hello")).end).toBe("done");
    expect(notes().filter((note) => "remote" in note)).toEqual([]);
  });

  it("asks Claude for its list again at each question", async () => {
    const { say, prompts } = await chat("no second list");
    expect((await say("say hello")).end).toBe("done");
    expect((await say("say again")).end).toBe("notClosed");
    expect(prompts()).toHaveLength(2);
  });

  it("takes a Stop before the list as a Stop", async () => {
    const { app, send, prompts, replied, conversationId } = await chat("slow to list");
    await send("say hello");
    await until(() => prompts().length);
    await app.ask({ action: "stop", conversationId });
    expect((await replied()).end).toBe("stopped");
  });

  it("goes on when Claude shortens a long conversation", async () => {
    const { say } = await chat("compacts");
    const reply = await say("say hello");
    expect([words(reply), reply.end]).toEqual(["hello", "done"]);
  });

  it("refuses a call that names no tool use of the session", async () => {
    const { say, notes, cards } = await chat("a stranger");
    expect((await say("say hello")).end).toBe("done");
    expect(notes().find(({ stranger }) => stranger).stranger.error).toBeTruthy();
    expect(await cards()).toEqual([]);
  });

  it("gives nothing of a result that is not shared to the adapter or to Claude", async () => {
    const written = heard();
    const { app, say, send, replied, log, conversationId } = await chat("good", false);
    await say("select 1");
    const [hidden] = (await claims(app)).values();
    await hidden.run();
    await quiet();
    await send("say hello");
    await replied(2);
    const all = () => JSON.stringify(written.mock.calls) + fs.readFileSync(log, "utf8");
    expect(all()).toContain("select 1");
    expect(all()).not.toContain(marker);
    // The same search finds it once the person shares.
    await say("select 2");
    await app.ask({ action: "share", conversationId, share: true });
    const [shared] = (await claims(app)).values();
    await shared.run();
    await replied(4);
    expect(JSON.stringify(written.mock.calls)).toContain(marker);
  });

  it("reads one result shared afterwards, and keeps it private while Claude is not there", async () => {
    const { app, dir, say, replied, cards, prompts, conversationId } = await chat("good", false);
    await say("select 1\nselect 2");
    const [requestId, other] = await cards();
    for (const claim of (await claims(app)).values()) await claim.run({ status: "failed" });
    const share = {
      action: "shareResult",
      ...target,
      conversationId,
      requestId,
      result: { status: "failed", error: marker },
    };
    const env = { PATH: "", HOME: dir };
    const gone = { action: "agents", paths: { claude: null }, env, guard: [] };
    await app.ask(gone);
    expect(await app.ask(share)).toBeNull();
    const shown = async () =>
      (await app.ask({ action: "requests", conversationId, ids: [requestId, other] })).requests;
    expect(await shown()).toMatchObject([{ shared: false }, { shared: false }]);
    await app.ask({ ...gone, paths: { claude: standIn("claude") } });
    const { sharedAt } = await app.ask(share);
    expect(words(await replied(2))).toContain(marker);
    expect(prompts().join("")).not.toContain(marker);
    expect(await shown()).toMatchObject([{ sharedAt }, { shared: false }]);
  });

  it("proposes what to ask next, whole or not at all", async () => {
    const { say } = await chat();
    const reply = await say("say The answer.\n>> Which orders are missing?");
    expect(words(reply)).toBe("The answer.");
    expect(reply).toMatchObject({ next: "Which orders are missing?" });
    expect(await say("say Done.\n>> <script>?")).not.toHaveProperty("next");
  });

  it("kills an adapter and a Claude that ignore Stop, with what they started", async () => {
    const { app, send, prompts, replied, notes, pid, conversationId } = await chat("deaf");
    await send("wait here");
    await until(() => prompts().length);
    await app.ask({ action: "stop", conversationId });
    expect((await replied()).end).toBe("stopped");
    const { adapter } = notes().find((note) => note.adapter);
    const { child } = notes().find((note) => note.child);
    await until(() => [pid(), adapter, child].every(gone), "all three to leave");
  });
});
