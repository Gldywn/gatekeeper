import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { responseSignal } from "../src/mcp.js";
import type { startRuntime } from "../src/runtime.js";

export const MAX_SESSIONS_PER_ACCESS = 32;
export const MAX_SESSIONS_PER_TRANSPORT = 128;
const HTTP_IDLE_MS = 30 * 60_000;

type Runtime = Pick<Awaited<ReturnType<typeof startRuntime>>, "createSession">;
type Kind = "http" | "relay";

export class ServiceSessions {
  private readonly live = new Map<
    string,
    { kind: Kind; registrationId: string | null; expired(): boolean }
  >();

  constructor(private readonly runtime: Runtime) {}

  registrationFor(sessionId: string) {
    return this.live.get(sessionId)?.registrationId;
  }

  // A trusted launcher can supply null for an unregistered stream. All such
  // streams share one limit. A failed authentication must never reach here.
  open(transport: Transport, kind: Kind, registrationId: string | null) {
    let count = 0;
    let total = 0;
    for (const [id, session] of this.live) {
      if (session.expired() && !this.live.has(id)) continue;
      if (session.registrationId === registrationId) count++;
      if (session.kind === kind) total++;
    }
    if (count >= MAX_SESSIONS_PER_ACCESS || total >= MAX_SESSIONS_PER_TRANSPORT) return;

    let deadline = kind === "http" ? Date.now() + HTTP_IDLE_MS : Infinity;
    let calls = 0;
    const { server, sessionId } = this.runtime.createSession(null, () => !expired());
    const close = () => server.close();
    // Wall time can jump past the deadline during sleep, before the idle
    // timer fires. Refuse new calls but let an existing wait reach its deadline.
    function expired() {
      if (Date.now() < deadline) return false;
      deadline = -Infinity;
      if (!calls) void close();
      return true;
    }

    const idle = kind === "http" ? setTimeout(close, HTTP_IDLE_MS).unref() : undefined;
    if (idle) {
      const receive = transport.onmessage;
      transport.onmessage = (msg, extra) => {
        if (isJSONRPCRequest(msg) && msg.method === "tools/call") {
          deadline = Date.now() + HTTP_IDLE_MS;
          idle.refresh();
          const response = responseSignal.getStore();
          if (response && !response.aborted) {
            calls++;
            response.addEventListener(
              "abort",
              () => {
                calls--;
                expired();
              },
              { once: true },
            );
          }
        }
        receive?.(msg, extra);
      };
    }
    this.live.set(sessionId, { kind, registrationId, expired });
    const leave = transport.onclose;
    transport.onclose = () => {
      clearTimeout(idle);
      this.live.delete(sessionId);
      leave?.();
    };
    return { sessionId, expired, close, connected: server.connect(transport) };
  }
}
