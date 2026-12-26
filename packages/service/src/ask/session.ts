import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ASK_START_MS, ASK_STOP_MS } from "../config.js";
import { lines } from "../private.js";
import { MAX_INPUT } from "../protocol.js";
import {
  type AskEvent,
  AskFailure,
  type AskSession,
  type AskStart,
  type AskTool,
  type AskTools,
} from "./agent.js";

export type Json = Record<string, unknown>;
type Id = number | string;
type Child = ChildProcessByStdio<Writable, Readable, null>;
interface Message {
  id?: Id;
  method?: string;
  params?: Json;
  result?: Json;
  error?: { code?: number; message?: string } | null;
}

interface Reply {
  id?: string;
  events: AskEvent[];
  wake(): void;
  stop: AbortController;
}

/** The agent answered a request with an error. Its words can hold a question, so they do not stay. */
export class Refused extends Error {
  constructor(
    readonly code?: number,
    /** It does not know what we asked for, or Claude's adapter says that Claude is too old. */
    readonly old = false,
  ) {
    super("Refused.");
  }
}

/** One process that speaks JSON-RPC, a message a line. What follows is the same for every agent. */
export abstract class Session implements AskSession {
  protected reply?: Reply;
  private readonly waiting = new Map<
    Id,
    { resolve(result: Json): void; reject(error: Error): void }
  >();
  private readonly exited: Promise<unknown>;
  private last = 0;
  private ended?: Error;

  constructor(
    private readonly child: Child,
    private readonly tools: AskTools,
    protected readonly list: AskTool[],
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

  /** Opens the closed session. Throws `AskFailure` if the agent does not confirm it. */
  abstract open(options: AskStart): Promise<void>;
  /** Sends one text. The reply comes back through `push`. */
  protected abstract ask(text: string): Promise<void>;
  /** Asks the agent to end the reply that runs. */
  protected abstract cancel(): void;
  /** Takes what the agent says or, with an `id`, asks. */
  protected abstract heard(method: string, params: Json, id?: Id): void;

  private async read() {
    try {
      for await (const line of lines(this.child.stdout, MAX_INPUT)) this.receive(JSON.parse(line));
      this.end(Error("Agent stopped."));
    } catch (error) {
      // Nothing the agent wrote may leave with an error: it can name the person.
      this.end(error instanceof AskFailure ? error : Error("Agent stopped."));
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

  protected write(message: object) {
    if (!this.ended) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  protected request(method: string, params: object): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.ended) return reject(this.ended);
      this.waiting.set(++this.last, { resolve, reject });
      this.write({ id: this.last, method, params });
    });
  }

  // Permissions included: nothing here can be allowed.
  protected refuse(id: Id) {
    this.write({ id, error: { code: -32601, message: "Not available" } });
  }

  private receive({ id, method, params = {}, result, error }: Message) {
    if (method !== undefined) return this.heard(method, params, id);
    const answer = this.waiting.get(id!);
    this.waiting.delete(id!);
    if (error !== undefined) {
      const { code = 0, message = "" } = error ?? {};
      const old = (code <= -32600 && code >= -32602) || /\bis too old\b/.test(message);
      answer?.reject(new Refused(code, old));
    } else answer?.resolve(result ?? {});
  }

  protected push(event: AskEvent, reply: Reply | null | undefined = this.reply) {
    reply?.events.push(event);
    reply?.wake();
  }

  /** Runs one of our tools for a reply. */
  protected async use(name: string, input: unknown, reply: Reply | null | undefined = this.reply) {
    try {
      if (reply) return await this.tools.call(name, input ?? {}, reply.stop.signal);
    } catch {
      // Stopped, or its access is gone.
    }
    return { ok: false, text: "Request unavailable." };
  }

  async *prompt(text: string): AsyncGenerator<AskEvent> {
    if (!this.alive()) throw this.ended;
    let wake = () => {};
    const reply = { events: [] as AskEvent[], wake: () => wake(), stop: new AbortController() };
    this.reply = reply;
    let said = false;
    let apart = false;
    try {
      await this.ask(text);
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
    this.cancel();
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

export async function start(
  Agent: new (child: Child, tools: AskTools, list: AskTool[]) => Session,
  command: string[],
  options: AskStart,
): Promise<AskSession> {
  const { cwd, env, guard = [], tools, signal } = options;
  const list = await tools.list();
  const [program, ...args] = [...guard, ...command];
  const child = spawn(program, args, {
    cwd,
    env,
    detached: true,
    // Its own messages can hold a question or a row. Nobody reads them, so they go nowhere.
    stdio: ["pipe", "pipe", "ignore", "pipe"],
  }) as unknown as Child;
  const session = new Agent(child, tools, list);
  const cancel = () => session.end(Error("Stopped."));
  const late = setTimeout(cancel, ASK_START_MS);
  signal.addEventListener("abort", cancel);
  if (signal.aborted) cancel();
  try {
    await session.open(options);
    return session;
  } catch (error) {
    session.end(error as Error);
    // Only a version that does not know this start is told to the person as one to update.
    throw error instanceof Refused && error.old ? new AskFailure("unsupported") : error;
  } finally {
    clearTimeout(late);
    signal.removeEventListener("abort", cancel);
  }
}
