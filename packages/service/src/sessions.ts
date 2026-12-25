import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Result } from "@modelcontextprotocol/sdk/types.js";
import type { AskBinding } from "./queue.js";

export const MAX_SESSIONS_PER_ACCESS = 32;
export const MAX_SESSIONS_PER_TRANSPORT = 128;

type CreateSession = (
  registrationId: string,
  ask?: AskBinding,
) =>
  | {
      server: McpServer;
      sessionId: string;
      finalize: (result: Result) => Result;
    }
  | undefined;

export class ServiceSessions {
  private readonly live = new Map<string, { registrationId: string; close(): Promise<void> }>();
  private stopped = false;

  constructor(
    private readonly createSession: CreateSession,
    private readonly ready: () => boolean,
  ) {}

  async disconnect(registrationId?: string) {
    if (registrationId === undefined) this.stopped = true;
    const closing = [];
    for (const [id, session] of this.live) {
      if (registrationId !== undefined && session.registrationId !== registrationId) continue;
      this.live.delete(id);
      closing.push(session.close());
    }
    await Promise.all(closing);
  }

  registrationFor(sessionId: string) {
    return this.live.get(sessionId)?.registrationId;
  }

  open(transport: Transport, registrationId: string, ask?: AskBinding) {
    if (this.stopped || !registrationId || !this.ready()) return;
    if (this.live.size >= MAX_SESSIONS_PER_TRANSPORT) return;
    let count = 0;
    for (const session of this.live.values()) {
      if (session.registrationId === registrationId && ++count >= MAX_SESSIONS_PER_ACCESS) return;
    }

    const created = this.createSession(registrationId, ask && { ...ask });
    if (!created) return;
    const { server, sessionId, finalize } = created;
    const close = () => server.close();
    this.live.set(sessionId, { registrationId, close });
    const leave = transport.onclose;
    transport.onclose = () => {
      this.live.delete(sessionId);
      leave?.();
    };
    const send = transport.send.bind(transport);
    transport.send = (msg, options) => {
      if ("result" in msg) msg.result = finalize(msg.result);
      return send(msg, options);
    };
    return { sessionId, close, connected: server.connect(transport) };
  }
}
