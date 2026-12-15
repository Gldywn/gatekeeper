import { type KeyObject, sign } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializedNotification, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AccessRegistry } from "./access.js";
import { MAX_INPUT, supported } from "./protocol.js";
import { MAX_SESSIONS_PER_TRANSPORT, type ServiceSessions } from "./sessions.js";

async function* lines(socket: Socket) {
  let partial = "";
  socket.setEncoding("utf8");
  for await (const chunk of socket) {
    const parts = (partial + chunk).split("\n");
    partial = parts.pop()!;
    for (const line of parts) {
      if (Buffer.byteLength(line) > MAX_INPUT) throw new Error();
      yield line;
    }
    if (Buffer.byteLength(partial) > MAX_INPUT) throw new Error();
  }
}

export function serviceProof(hello: string, key: KeyObject) {
  // The relay compares the signed PID with the kernel's peer PID on this connection.
  return sign(null, Buffer.from(`${hello} ${process.pid}`), key).toString("base64");
}

async function serve(
  service: ServiceSessions,
  socket: Socket,
  accesses: AccessRegistry,
  key: KeyObject,
) {
  socket.setTimeout(5000, () => socket.destroy());
  const input = lines(socket);
  const hello = (await input.next()).value;
  if (!hello || !/^Gatekeeper\/1 [\w.+-]{1,64} [\w+/]{43}=$/.test(hello)) {
    socket.end("Unsupported\n");
    return;
  }
  socket.write(`${serviceProof(hello, key)}\n`);
  const secret = (await input.next()).value || undefined;
  const registrationId = accesses.authenticate("relay", secret);
  if (socket.destroyed) return;
  if (!registrationId) {
    socket.end("Denied\n");
    return;
  }
  const unsubscribe = accesses.onChange((id) => {
    if (registrationId === id) socket.destroy();
  });
  socket.once("close", unsubscribe);

  const transport: Transport = {
    async start() {},
    send(message) {
      return new Promise<void>((resolve, reject) => {
        socket.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
      });
    },
    async close() {
      socket.destroy();
      transport.onclose?.();
    },
  };
  const session = service.open(transport, "relay", registrationId);
  if (!session) {
    // Capacity is temporary. EOF lets the relay retry initialization.
    socket.destroy();
    return;
  }
  try {
    await session.connected;
    socket.write("Gatekeeper/1\n");
    let phase: "initialize" | "initialized" | "ready" = "initialize";
    for await (const line of input) {
      const current = accesses.authenticate("relay", secret);
      if (socket.destroyed || !current || current !== service.registrationFor(session.sessionId))
        return;
      const msg = deserializeMessage(line);
      if (phase === "initialize") {
        if (!supported(msg)) {
          socket.end("Unsupported\n");
          return;
        }
        phase = "initialized";
      } else if (phase === "initialized") {
        if (!isInitializedNotification(msg) || "id" in msg) return;
        phase = "ready";
        socket.setTimeout(0);
      } else if (isJSONRPCRequest(msg) && msg.method === "initialize") {
        return;
      }
      transport.onmessage?.(msg);
    }
  } finally {
    await session.close();
  }
}

export async function listenSocket(
  service: ServiceSessions,
  path: string,
  accesses: AccessRegistry,
  key: KeyObject,
) {
  const dir = lstatSync(dirname(path));
  if (
    !isAbsolute(path) ||
    Buffer.byteLength(path) >= 104 ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    (dir.mode & 0o077) !== 0
  )
    throw new Error("Private socket directory required.");

  const streams = new Map<Socket, Promise<void>>();
  const listener = createServer((socket) => {
    const finished = serve(service, socket, accesses, key).catch(() => {
      socket.destroy();
    });
    streams.set(socket, finished);
    socket.once("close", () => streams.delete(socket));
  });
  listener.maxConnections = MAX_SESSIONS_PER_TRANSPORT;
  listener.listen(path);
  await once(listener, "listening");
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    listener.close();
    throw error;
  }
  return {
    async close() {
      const closed = once(listener, "close");
      listener.close();
      for (const stream of streams.keys()) stream.destroy();
      await Promise.all([closed, ...streams.values()]);
    },
  };
}
