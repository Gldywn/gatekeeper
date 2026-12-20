import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CancelledNotificationSchema,
  isJSONRPCRequest,
  type RequestId,
  type Result,
} from "@modelcontextprotocol/sdk/types.js";

export const MAX_SESSIONS_PER_ACCESS = 32;
export const MAX_SESSIONS_PER_TRANSPORT = 128;
const HTTP_IDLE_MS = 30 * 60_000;

type CreateSession = (
  present: () => boolean,
  registrationId: string,
) => { server: McpServer; sessionId: string; finalize?: (result: Result) => Result };
type Kind = "http" | "relay";

export class ServiceSessions {
  private readonly live = new Map<
    string,
    { kind: Kind; registrationId: string; expired(): boolean; close(): Promise<void> }
  >();
  private stopped = false;

  constructor(
    private readonly createSession: CreateSession,
    private readonly ready: () => boolean = () => true,
  ) {}

  async disconnect(registrationId?: string, kind?: Kind) {
    if (registrationId === undefined) this.stopped = true;
    const closing = [];
    for (const [id, session] of this.live) {
      if (registrationId !== undefined && session.registrationId !== registrationId) continue;
      if (kind && session.kind !== kind) continue;
      this.live.delete(id);
      closing.push(session.close());
    }
    await Promise.all(closing);
  }

  registrationFor(sessionId: string) {
    return this.live.get(sessionId)?.registrationId;
  }

  open(transport: Transport, kind: Kind, registrationId: string) {
    if (this.stopped || !registrationId || !this.ready()) return;
    let count = 0;
    let total = 0;
    for (const [id, session] of this.live) {
      if (session.expired() && !this.live.has(id)) continue;
      if (session.registrationId === registrationId) count++;
      if (session.kind === kind) total++;
    }
    if (count >= MAX_SESSIONS_PER_ACCESS || total >= MAX_SESSIONS_PER_TRANSPORT) return;

    let deadline = kind === "http" ? Date.now() + HTTP_IDLE_MS : Infinity;
    const calls = new Set<RequestId>();
    const { server, sessionId, finalize } = this.createSession(() => !expired(), registrationId);
    const close = () => server.close();
    // Wall time can jump past the deadline during sleep, before the idle
    // timer fires. Refuse new calls but let an existing wait reach its deadline.
    function expire() {
      deadline = -Infinity;
      if (!calls.size) void close();
    }
    function expired() {
      if (Date.now() < deadline) return false;
      expire();
      return true;
    }

    const idle = kind === "http" ? setTimeout(expire, HTTP_IDLE_MS).unref() : undefined;
    this.live.set(sessionId, { kind, registrationId, expired, close });
    const leave = transport.onclose;
    transport.onclose = () => {
      clearTimeout(idle);
      this.live.delete(sessionId);
      leave?.();
    };
    const channel = idle
      ? httpChannel(transport, calls, expired, () => {
          deadline = Date.now() + HTTP_IDLE_MS;
          idle.refresh();
        })
      : transport;
    if (finalize) {
      const send = channel.send.bind(channel);
      channel.send = (msg, options) => {
        if ("result" in msg) msg.result = finalize(msg.result);
        return send(msg, options);
      };
    }
    return { sessionId, expired, close, connected: server.connect(channel) };
  }
}

function httpChannel(
  transport: Transport,
  calls: Set<RequestId>,
  expired: () => boolean,
  touch: () => void,
): Transport {
  // The SDK dispatches even after a pre-existing onmessage callback returns.
  // Admit the message before forwarding it, and track calls through their reply.
  const channel: Transport = {
    get sessionId() {
      return transport.sessionId;
    },
    start: () => transport.start(),
    close: () => transport.close(),
    async send(msg, options) {
      try {
        await transport.send(msg, options);
      } finally {
        if ("id" in msg && msg.id !== undefined && calls.delete(msg.id)) expired();
      }
    },
  };
  const receive = transport.onmessage;
  const release = transport.onclose;
  transport.onclose = () => {
    release?.();
    channel.onclose?.();
  };
  transport.onerror = (error) => channel.onerror?.(error);
  transport.onmessage = (msg, extra) => {
    if ("method" in msg && msg.method === "notifications/cancelled" && !("id" in msg)) {
      // Only a reply releases both the SDK's request ID and its POST stream.
      const id = CancelledNotificationSchema.safeParse(msg).data?.params.requestId;
      if (id !== undefined) {
        void channel
          .send({
            jsonrpc: "2.0",
            id,
            error: { code: -32800, message: "The wait was cancelled." },
          })
          .catch(() => {});
      }
    } else {
      if (expired()) return;
      if (isJSONRPCRequest(msg) && msg.method === "tools/call") {
        touch();
        calls.add(msg.id);
      }
    }
    receive?.(msg, extra);
    channel.onmessage?.(msg, extra);
  };
  return channel;
}
