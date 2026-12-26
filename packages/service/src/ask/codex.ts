import { SERVER_IDENTITY } from "../version.js";
import { type AskAgent, AskFailure, type AskStart } from "./agent.js";
import { type Json, Session, start } from "./session.js";

interface Item {
  type?: string;
  tool?: string;
  namespace?: string | null;
}

// What a reply is made of. Anything else is an ability we did not give, so the process ends.
const QUIET = new Set(["userMessage", "agentMessage", "reasoning", "contextCompaction"]);

class Codex extends Session {
  private readonly names = new Set(this.list.map(({ name }) => name));
  private thread?: string;

  async open({ cwd, rules }: AskStart) {
    await this.request("initialize", {
      clientInfo: { name: "gatekeeper", title: "Gatekeeper", ...SERVER_IDENTITY },
      capabilities: { experimentalApi: true },
    });
    this.write({ method: "initialized" });
    const { account, requiresOpenaiAuth } = await this.request("account/read", {
      refreshToken: false,
    });
    if (requiresOpenaiAuth && !account) throw new AskFailure("signedOut");
    const start = await this.request("thread/start", {
      cwd,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      isolatedDynamicTools: true,
      baseInstructions: "You answer questions about a database.",
      developerInstructions: rules,
      dynamicTools: this.list.map((tool) => ({ type: "function", ...tool })),
      config: { web_search: "disabled" },
    });
    if (start.isolatedDynamicTools !== true) throw new AskFailure("unsupported");
    if (!Array.isArray(start.instructionSources) || start.instructionSources.length)
      throw new AskFailure("notClosed");
    this.thread = (start.thread as { id: string }).id;
  }

  protected meaning(code: number) {
    // It does not know how to open the closed thread.
    if (!this.thread && (code === -32600 || code === -32601)) return new AskFailure("unsupported");
  }

  protected heard(method: string, params: Json, id?: number | string) {
    if (id !== undefined) {
      if (method === "item/tool/call") this.answer(id, params).catch((error) => this.end(error));
      else this.refuse(id);
      return;
    }
    const reply = this.current(params.turnId ?? (params.turn as Json | undefined)?.id);
    switch (method) {
      case "item/started":
      case "item/completed": {
        const item = (params.item ?? {}) as Item;
        this.check(item);
        if (method !== "item/started") return;
        if (item.type === "dynamicToolCall") this.push({ tool: item.tool! }, reply);
        // Two texts of one reply are two paragraphs.
        if (item.type === "agentMessage") this.push({ text: "" }, reply);
        break;
      }
      case "item/agentMessage/delta":
        // Half a character would make the whole message unreadable for the host.
        this.push({ text: String(params.delta).toWellFormed() }, reply);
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
        this.push({ end }, reply);
      }
    }
  }

  // What is late from an earlier turn belongs to no reply.
  private current(turn: unknown) {
    const { reply } = this;
    return reply?.id && turn !== undefined && turn !== reply.id ? null : reply;
  }

  private check({ type, tool, namespace }: Item) {
    if (type === "dynamicToolCall" ? this.names.has(tool!) && !namespace : QUIET.has(type!)) return;
    throw new AskFailure("notClosed");
  }

  private async answer(id: number | string, params: Json) {
    const reply = this.current(params.turnId);
    const { tool, namespace, threadId } = params as Item & { threadId?: string };
    if (!this.names.has(tool!) || namespace || threadId !== this.thread)
      return this.end(new AskFailure("notClosed"));
    const { text, ok } = await this.use(tool!, params.arguments, reply);
    this.write({ id, result: { contentItems: [{ type: "inputText", text }], success: ok } });
  }

  protected async ask(text: string) {
    const { reply } = this;
    const input = [{ type: "text", text, text_elements: [] }];
    const { turn } = await this.request("turn/start", { threadId: this.thread, input });
    Object.assign(reply!, { id: (turn as { id: string }).id });
  }

  protected cancel() {
    const turnId = this.reply?.id;
    if (turnId) this.request("turn/interrupt", { threadId: this.thread, turnId }).catch(() => {});
  }
}

export const codex: AskAgent = {
  id: "codex-cli",
  start: (options) =>
    start(Codex, [options.path, "app-server", "-c", "features.plugins=false"], options),
};
