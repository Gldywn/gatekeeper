import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ASK_START_MS, ASK_STOP_MS } from "../config.js";
import { lines } from "../private.js";
import { MAX_INPUT } from "../protocol.js";
import { SERVER_IDENTITY } from "../version.js";
import {
  type AskAgent,
  type AskEvent,
  AskFailure,
  type AskSession,
  type AskTools,
} from "./agent.js";

type Json = Record<string, unknown>;
interface Item {
  type?: string;
  tool?: string;
  namespace?: string | null;
}
interface Message {
  id?: number | string;
  method?: string;
  params?: Json;
  result?: Json;
  error?: unknown;
}

// What a reply is made of. Anything else is an ability we did not give, so the process ends.
const QUIET = new Set(["userMessage", "agentMessage", "reasoning", "contextCompaction"]);

class Codex implements AskSession {
  readonly thread: { id?: string } = {};
  private readonly waiting = new Map<
    number,
    { resolve(result: Json): void; reject(error: Error): void }
  >();
  private readonly exited: Promise<unknown>;
  private last = 0;
  private ended?: Error;
  private reply?: { id?: string; events: AskEvent[]; wake(): void; stop: AbortController };

  constructor(
    private readonly child: ChildProcessByStdio<Writable, Readable, null>,
    private readonly names: Set<string>,
    private readonly tools: AskTools,
  ) {
    this.exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    // A process that has gone answers nobody. The reader sees its end.
    child.on("error", () => this.end(Error("Agent unavailable.")));
    child.stdin.on("error", () => {});
    const hold = child.stdio[3];
    hold?.on("error", () => {});
    void this.exited.then(() => hold?.destroy());
    void this.read();
  }

  private async read() {
    try {
      for await (const line of lines(this.child.stdout, MAX_INPUT)) this.receive(JSON.parse(line));
      this.end(Error("Agent stopped."));
    } catch (error) {
      this.end(error as Error);
    }
  }

  // At once, without asking: nothing the process does after this is trusted.
  end(reason: Error) {
    if (this.ended) return;
    this.ended = reason;
    this.kill();
    for (const { reject } of this.waiting.values()) reject(reason);
    this.waiting.clear();
    this.reply?.stop.abort();
    this.reply?.wake();
  }

  private kill() {
    const { pid, exitCode, signalCode } = this.child;
    if (!pid || exitCode !== null || signalCode !== null) return;
    try {
      // It leads its own group, so what it started ends with it.
      process.kill(-pid, "SIGKILL");
    } catch {
      // It has just left.
    }
  }

  write(message: object) {
    if (!this.ended) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: object): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.ended) return reject(this.ended);
      this.waiting.set(++this.last, { resolve, reject });
      this.write({ id: this.last, method, params });
    });
  }

  private receive(message: Message) {
    const { id, method, params = {} } = message;
    if (method === undefined) {
      const answer = this.waiting.get(id as number);
      this.waiting.delete(id as number);
      if (message.error !== undefined) answer?.reject(Error("Refused."));
      else answer?.resolve(message.result ?? {});
      return;
    }
    if (id !== undefined) {
      if (method === "item/tool/call") void this.answer(id, params);
      // Permissions included: nothing here can be allowed.
      else this.write({ id, error: { code: -32601, message: "Not available" } });
      return;
    }
    const reply = this.current(params.turnId ?? (params.turn as Json | undefined)?.id);
    switch (method) {
      case "item/started":
      case "item/completed": {
        const item = (params.item ?? {}) as Item;
        this.check(item);
        if (method !== "item/started") return;
        if (item.type === "dynamicToolCall") reply?.events.push({ tool: item.tool! });
        // Two texts of one reply are two paragraphs.
        if (item.type === "agentMessage" && reply?.events) reply.events.push({ text: "" });
        break;
      }
      case "item/agentMessage/delta":
        // Half a character would make the whole message unreadable for the host.
        reply?.events.push({ text: String(params.delta).toWellFormed() });
        break;
      case "turn/completed": {
        const turn = params.turn as { status?: string; error?: { codexErrorInfo?: unknown } };
        const end =
          turn.status === "completed"
            ? "done"
            : turn.status === "interrupted"
              ? "stopped"
              : turn.error?.codexErrorInfo === "usageLimitExceeded"
                ? "limit"
                : "failed";
        reply?.events.push({ end });
      }
    }
    reply?.wake();
  }

  // What is late from an earlier turn belongs to no reply.
  private current(turn: unknown) {
    const { reply } = this;
    return reply?.id && turn !== undefined && turn !== reply.id ? undefined : reply;
  }

  private check({ type, tool, namespace }: Item) {
    if (type === "dynamicToolCall" ? this.names.has(tool!) && !namespace : QUIET.has(type!)) return;
    throw new AskFailure("notClosed");
  }

  private async answer(id: number | string, params: Json) {
    const reply = this.current(params.turnId);
    const { tool, namespace, threadId } = params as Item & { threadId?: string };
    let answer = { ok: false, text: "Request unavailable." };
    if (!this.names.has(tool!) || namespace || threadId !== this.thread.id)
      return this.end(new AskFailure("notClosed"));
    try {
      if (reply) answer = await this.tools.call(tool!, params.arguments ?? {}, reply.stop.signal);
    } catch {
      // Stopped, or its access is gone.
    }
    const contentItems = [{ type: "inputText", text: answer.text }];
    this.write({ id, result: { contentItems, success: answer.ok } });
  }

  async *prompt(text: string): AsyncGenerator<AskEvent> {
    if (!this.alive()) throw this.ended;
    let wake = () => {};
    const reply = { events: [] as AskEvent[], wake: () => wake(), stop: new AbortController() };
    this.reply = reply;
    let said = false;
    let apart = false;
    try {
      const input = [{ type: "text", text, text_elements: [] }];
      const { turn } = await this.request("turn/start", { threadId: this.thread.id, input });
      Object.assign(reply, { id: (turn as { id: string }).id });
      for (;;) {
        // Events also come while one is handed over, so the queue is read until it is empty.
        for (let event = reply.events.shift(); event; event = reply.events.shift()) {
          // It used something else: whatever it said meanwhile does not end the reply as usual.
          if (this.ended instanceof AskFailure) throw this.ended;
          if (!("text" in event)) yield event;
          else if (!event.text) apart = said;
          else {
            yield { text: apart ? `\n\n${event.text}` : event.text };
            apart = false;
            said = true;
          }
          if ("end" in event) return;
        }
        if (this.ended) throw this.ended;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      reply.stop.abort();
      this.reply = undefined;
    }
  }

  async interrupt() {
    const { reply } = this;
    if (!reply) return;
    reply.stop.abort();
    if (reply.id)
      this.request("turn/interrupt", { threadId: this.thread.id, turnId: reply.id }).catch(
        () => {},
      );
    for (const until = performance.now() + ASK_STOP_MS; this.reply === reply; ) {
      if (performance.now() >= until || this.ended) return this.close();
      await delay(20);
    }
  }

  async close() {
    this.child.stdin.end();
    await Promise.race([this.exited, delay(ASK_STOP_MS)]);
    this.end(Error("Agent stopped."));
    await this.exited;
  }

  alive() {
    return !this.ended;
  }
}

export const codex: AskAgent = {
  id: "codex-cli",
  async start({ path, env, cwd, rules, tools, signal, guard = [] }) {
    const list = await tools.list();
    const args = [...guard, path, "app-server", "-c", "features.plugins=false"];
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env,
      detached: true,
      // Its own messages can hold a question or a row. Nobody reads them, so they go nowhere.
      stdio: ["pipe", "pipe", "ignore", "pipe"],
    }) as unknown as ChildProcessByStdio<Writable, Readable, null>;
    const session = new Codex(child, new Set(list.map(({ name }) => name)), tools);
    const cancel = () => session.end(Error("Stopped."));
    const late = setTimeout(cancel, ASK_START_MS);
    signal.addEventListener("abort", cancel);
    if (signal.aborted) cancel();
    try {
      await session.request("initialize", {
        clientInfo: { name: "gatekeeper", title: "Gatekeeper", ...SERVER_IDENTITY },
        capabilities: { experimentalApi: true },
      });
      session.write({ method: "initialized" });
      const { account, requiresOpenaiAuth } = await session.request("account/read", {
        refreshToken: false,
      });
      if (requiresOpenaiAuth && !account) throw new AskFailure("signedOut");
      const start = await session.request("thread/start", {
        cwd,
        ephemeral: true,
        sandbox: "read-only",
        approvalPolicy: "never",
        environments: [],
        isolatedDynamicTools: true,
        baseInstructions: "You answer questions about a database.",
        developerInstructions: rules,
        dynamicTools: list.map((tool) => ({ type: "function", ...tool })),
        config: { web_search: "disabled" },
      });
      if (start.isolatedDynamicTools !== true) throw new AskFailure("unsupported");
      if (!Array.isArray(start.instructionSources) || start.instructionSources.length)
        throw new AskFailure("notClosed");
      session.thread.id = (start.thread as { id: string }).id;
      return session;
    } catch (error) {
      session.end(error as Error);
      // A version that does not know this start, or does not answer it, cannot be closed.
      throw error instanceof AskFailure || signal.aborted ? error : new AskFailure("unsupported");
    } finally {
      clearTimeout(late);
      signal.removeEventListener("abort", cancel);
    }
  },
};
