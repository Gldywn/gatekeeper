import { type KeyObject, sign } from "node:crypto";
import type { Socket } from "node:net";
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializedNotification, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { startRuntime } from "../src/runtime.js";
import type { AccessRegistry } from "./access.js";
import { lines, listenPrivate } from "./private.js";
import { supported } from "./protocol.js";

type Runtime = Awaited<ReturnType<typeof startRuntime>>;

export function serviceProof(hello: string, key: KeyObject) {
  // The relay compares the signed PID with the kernel's peer PID on this connection.
  return sign(null, Buffer.from(`${hello} ${process.pid}`), key).toString("base64");
}

async function serve(
  runtime: Pick<Runtime, "createSession">,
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
  const { server } = runtime.createSession(null);
  try {
    await server.connect(transport);
    socket.write("Gatekeeper/1\n");
    let phase: "initialize" | "initialized" | "ready" = "initialize";
    for await (const line of input) {
      if (socket.destroyed || accesses.authenticate("relay", secret) !== registrationId) return;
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
    await server.close();
  }
}

export async function listenSocket(
  runtime: Pick<Runtime, "createSession">,
  path: string,
  accesses: AccessRegistry,
  key: KeyObject,
) {
  return listenPrivate(path, (socket) => serve(runtime, socket, accesses, key));
}
