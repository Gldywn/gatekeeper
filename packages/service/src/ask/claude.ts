import { setTimeout as delay } from "node:timers/promises";
import { ASK_LIST_MS } from "../config.js";
import { SERVER_IDENTITY } from "../version.js";
import { adapter } from "./adapter.js";
import { type AskAgent, type AskEvent, AskFailure, type AskStart } from "./agent.js";
import { type Json, Session, start } from "./session.js";

const SERVER = "gatekeeper";
// Codes of the Agent Client Protocol.
const AUTH_REQUIRED = -32000;
const QUOTA_EXCEEDED = -32003;
// Read before any other settings, whatever the person's `claude` adds to its own command line. Only
// the hooks of an organization stay.
const POLICY = {
  allowManagedHooksOnly: true,
  disableClaudeAiConnectors: true,
  disableRemoteControl: true,
};

/** What Claude says of itself at the start of each reply, its mode, and each message it is given. */
interface Said {
  type?: string;
  subtype?: string;
  permissionMode?: string;
  tools?: string[];
  mcp_servers?: { name: string }[];
  plugins?: { path: string }[];
  origin?: { kind: string };
}
interface Update {
  sessionUpdate?: string;
  content?: { type?: string; text?: string };
  _meta?: { claudeCode?: { toolName?: string } };
}
type Id = number | string;

class Claude extends Session {
  // By the name Claude gives them.
  private readonly names = new Map<string, string>(
    this.list.map(({ name }) => [`mcp__${SERVER}__${name}`, name]),
  );
  private id?: unknown;
  private manual = false;
  // Whether Claude has said for this reply that it has our tools and nothing else.
  private listed = false;

  async open({ cwd, rules }: AskStart) {
    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "gatekeeper", title: "Gatekeeper", ...SERVER_IDENTITY },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        // Otherwise the adapter writes its notices inside the reply, and shows a compaction as a tool.
        session: { notices: {}, compaction: {} },
      },
    });
    const { sessionId } = await this.request("session/new", {
      cwd,
      mcpServers: [{ type: "acp", name: SERVER, serverId: SERVER }],
      _meta: {
        systemPrompt: rules,
        claudeCode: {
          options: {
            tools: [],
            settingSources: [],
            strictMcpConfig: true,
            persistSession: false,
            // The adapter would run a command or open a file named in the question.
            verbatimPrompts: true,
            allowDangerouslySkipPermissions: false,
            allowedTools: [`mcp__${SERVER}`],
            managedSettings: POLICY,
          },
          emitRawSDKMessages: [
            { type: "system", subtype: "init" },
            { type: "system", subtype: "status" },
            { type: "user" },
          ],
        },
      },
    });
    this.id = sessionId;
    // Without it the adapter can start in a mode that approves by itself.
    await this.request("session/set_mode", { sessionId, modeId: "default" });
    this.manual = true;
  }

  protected meaning(code: number, words: string) {
    if (code === AUTH_REQUIRED) return new AskFailure("signedOut");
    // The adapter has no code for it. Said another way, it is a start that failed.
    if (!this.id && /\bis too old\b/.test(words)) return new AskFailure("unsupported");
  }

  protected heard(method: string, params: Json, id?: Id) {
    if (id !== undefined) {
      if (method === "mcp/message") this.serve(id, params).catch((error) => this.end(error));
      else this.refuse(id);
    } else if (method === "_claude/sdkMessage") this.check(params.message as Said);
    else if (method === "session/update") this.update(params.update as Update);
  }

  private check(said: Said) {
    const { type, subtype, permissionMode, tools, mcp_servers = [], plugins, origin } = said;
    if (subtype === "init") {
      this.listed =
        permissionMode === "default" &&
        !!tools &&
        new Set(tools).size === this.names.size &&
        tools.every((name) => this.names.has(name)) &&
        mcp_servers.length === 1 &&
        mcp_servers[0].name === SERVER &&
        // What is part of Claude Code itself says so in place of a folder.
        !!plugins?.every(({ path }) => path === "builtin");
      if (this.listed) return;
    } else if (type === "user") {
      // Another session, a server or a task can write here too, and Claude always names them. Without a
      // name it is its own: the result of a tool, the mark of a Stop, a summary.
      if (!origin || origin.kind === "human") return;
    } else if (!this.manual || !permissionMode || permissionMode === "default") return;
    throw new AskFailure("notClosed");
  }

  private update({ sessionUpdate, content, _meta }: Update) {
    const tool = _meta?.claudeCode?.toolName;
    if (sessionUpdate === "tool_call" || tool !== undefined) {
      const name = this.names.get(tool!);
      if (!name) throw new AskFailure("notClosed");
      if (sessionUpdate !== "tool_call") return;
      this.push({ tool: name });
      // What it says before and after a tool are two paragraphs.
      this.push({ text: "" });
    } else if (sessionUpdate === "agent_message_chunk" && content?.type === "text")
      // Half a character would make the whole message unreadable for the host.
      this.push({ text: String(content.text).toWellFormed() });
  }

  // Our MCP server, on the channel we already hold.
  private async serve(id: Id, { sessionId, toolCallId, method, params }: Json) {
    const answer = (result: object) =>
      this.write({ id, result: { result: { resultType: "complete", ...result } } });
    const fixed = { ttlMs: 0, cacheScope: "private" };
    if (method === "server/discover")
      return answer({
        ...fixed,
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: SERVER, ...SERVER_IDENTITY } },
      });
    if (method === "tools/list") return answer({ ...fixed, tools: this.list });
    // The adapter names the tool use of the conversation a call belongs to. One without it comes
    // from another program.
    if (method !== "tools/call" || sessionId !== this.id || typeof toolCallId !== "string")
      return this.refuse(id);
    const { name, arguments: input } = params as { name: string; arguments?: unknown };
    if (!this.names.has(`mcp__${SERVER}__${name}`)) return this.end(new AskFailure("notClosed"));
    // The list comes by another way, and a call can overtake it. Until then our tools do not answer.
    const { reply } = this;
    const until = performance.now() + ASK_LIST_MS;
    while (!this.listed && this.reply === reply && performance.now() < until) await delay(20);
    if (!reply || this.reply !== reply) return this.refuse(id);
    if (!this.listed) return this.end(new AskFailure("notClosed"));
    const { text, ok } = await this.use(name, input);
    answer({ content: [{ type: "text", text }], isError: !ok });
  }

  protected async ask(text: string) {
    this.listed = false;
    const prompt = [{ type: "text", text }];
    const end = (event: AskEvent) => this.push(event);
    // Answered once the reply is over.
    this.request("session/prompt", { sessionId: this.id, prompt }).then(
      ({ stopReason }) => {
        if (stopReason === "cancelled") end({ end: "stopped" });
        else if (!this.listed) this.end(new AskFailure("notClosed"));
        else end({ end: stopReason === "end_turn" ? "done" : "failed" });
      },
      (error) => {
        if (error.code === QUOTA_EXCEEDED) end({ end: "limit" });
        // Claude may be gone behind the adapter, or signed out. The next question starts it again.
        else this.end(error);
      },
    );
  }

  protected cancel() {
    this.write({ method: "session/cancel", params: { sessionId: this.id } });
  }
}

export const claude: AskAgent = {
  id: "claude",
  start(options) {
    // This one makes the adapter write what it hears to a file.
    const { DEBUG_CLAUDE_AGENT_SDK: _, ...env } = options.env;
    // Claude reaches our tools on this machine, never through the person's proxy.
    const near = [env.NO_PROXY ?? env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
    return start(Claude, adapter, {
      ...options,
      env: {
        ...env,
        NO_PROXY: near,
        no_proxy: near,
        CLAUDE_CODE_EXECUTABLE: options.path,
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        CLAUDE_CODE_DISABLE_ORG_MEMORY: "1",
        CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
      },
    });
  },
};
