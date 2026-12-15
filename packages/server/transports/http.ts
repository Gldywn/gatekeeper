import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CancelledNotificationSchema,
  isInitializedNotification,
  isJSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { BROKER_HOST, ROSTER_IDLE_TTL_MS } from "../src/config.js";
import { responseSignal } from "../src/mcp.js";
import type { startRuntime } from "../src/runtime.js";
import type { AccessRegistry } from "./access.js";
import type { issueIdentity } from "./identity.js";
import { MAX_INPUT, supported } from "./protocol.js";

type Runtime = Awaited<ReturnType<typeof startRuntime>>;

const MAX_SESSIONS = 128;

async function message(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_INPUT) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function listenHttp(
  runtime: Pick<Runtime, "createSession">,
  accesses: AccessRegistry,
  { cert, key }: Awaited<ReturnType<typeof issueIdentity>>,
) {
  function open(registrationId: string) {
    const { server } = runtime.createSession(null);
    const id = randomUUID();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => id });
    let ready = false;
    let deadline = Date.now() + ROSTER_IDLE_TTL_MS;
    const idle = setTimeout(close, ROSTER_IDLE_TTL_MS).unref();
    function close() {
      if (sessions.delete(id)) void server.close();
    }
    transport.onclose = () => {
      clearTimeout(idle);
      sessions.delete(id);
    };
    transport.onmessage = (msg) => {
      // MCP recommends silence after cancellation, but only a reply releases both
      // the SDK's request ID and its POST stream. The client should ignore it.
      if ("method" in msg && msg.method === "notifications/cancelled" && !("id" in msg)) {
        const cancelled = CancelledNotificationSchema.safeParse(msg);
        const id = cancelled.data?.params.requestId;
        if (id !== undefined) {
          void transport
            .send({
              jsonrpc: "2.0",
              id,
              error: { code: -32800, message: "The wait was cancelled." },
            })
            .catch(() => {});
        }
      }
      if (isInitializedNotification(msg) && !("id" in msg)) ready = true;
      if (isJSONRPCRequest(msg) && msg.method === "tools/call") {
        deadline = Date.now() + ROSTER_IDLE_TTL_MS;
        idle.refresh();
      }
    };
    const session = {
      registrationId,
      transport,
      close,
      ready: () => ready,
      expired: () => Date.now() >= deadline,
    };
    sessions.set(id, session);
    return { session, connected: server.connect(transport) };
  }

  const sessions = new Map<string, ReturnType<typeof open>["session"]>();
  const listener = createServer({ cert, key, requestTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const reject = (status: number) => res.writeHead(status).end();
    if (req.url !== "/mcp") return reject(404);
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== authority)
      return reject(421);
    if (req.headers.origin !== undefined) return reject(403);
    const authorization = req.headersDistinct.authorization;
    const secret =
      authorization?.length === 1 && /^Bearer ([\w-]{43})$/i.exec(authorization[0])?.[1];
    if (!secret || !accesses.authenticate("https", secret)) return reject(401);
    // The SDK exposes incoming headers to tool handlers.
    delete req.headers.authorization;
    delete req.headersDistinct.authorization;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === "authorization") req.rawHeaders.splice(i, 2);
    }
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await message(req);
      } catch {
        return reject(400);
      }
      if (!body || Array.isArray(body)) return reject(400);
    }
    // A client may repeat the whole call on 401 or 404. Decide both after reading
    // the body and before dispatch, including when a session expired during upload.
    if (!listener.listening) return reject(503);
    const registrationId = accesses.authenticate("https", secret);
    if (!registrationId) return reject(401);
    const id = req.headers["mcp-session-id"];
    if (typeof id === "string") {
      const session = sessions.get(id);
      if (!session || session.registrationId !== registrationId) return reject(404);
      if (session.expired()) {
        session.close();
        return reject(404);
      }
      if (isJSONRPCRequest(body) && body.method === "tools/call") {
        if (!session.ready()) return reject(400);
        // The SDK ignores cancellation for falsy request IDs. Tie every wait
        // to its POST directly, even when the session stays open.
        const response = new AbortController();
        const requestId = body.id;
        res.once("close", () => {
          response.abort();
          // Release the SDK's stream mapping before the HTTP adapter drops it.
          if (!res.writableEnded) {
            session.transport.onmessage?.({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId },
            });
          }
        });
        return responseSignal.run(response.signal, () =>
          session.transport.handleRequest(req, res, body),
        );
      }
      return session.transport.handleRequest(req, res, body);
    }
    if (!supported(body)) return reject(400);
    if (sessions.size >= MAX_SESSIONS) return reject(503);
    const { session, connected } = open(registrationId);
    try {
      await connected;
      await session.transport.handleRequest(req, res, body);
    } finally {
      if (!session.transport.sessionId) session.close();
    }
  }

  listener.listen(0, BROKER_HOST);
  await once(listener, "listening");
  const { address, port } = listener.address() as AddressInfo;
  const authority = `${address}:${port}`;
  const unsubscribe = accesses.onChange((id, revoked) => {
    if (!revoked) return;
    for (const session of sessions.values()) {
      if (session.registrationId === id) session.close();
    }
  });
  return {
    url: new URL(`https://${authority}/mcp`),
    async close() {
      unsubscribe();
      const closed = once(listener, "close");
      listener.close();
      for (const session of sessions.values()) session.close();
      listener.closeAllConnections();
      await closed;
    },
  };
}
