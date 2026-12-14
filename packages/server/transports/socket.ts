import { once } from "node:events";
import { lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializedNotification, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { startRuntime } from "../src/runtime.js";
import { MAX_INPUT, supported } from "./protocol.js";

type Runtime = Awaited<ReturnType<typeof startRuntime>>;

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

async function serve(runtime: Pick<Runtime, "createSession">, socket: Socket) {
  socket.setTimeout(5000, () => socket.destroy());
  const input = lines(socket);
  const hello = (await input.next()).value;
  if (!hello || !/^Gatekeeper\/1 [\w.+-]{1,64}$/.test(hello)) {
    socket.end("Unsupported\n");
    return;
  }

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

export async function listenSocket(runtime: Pick<Runtime, "createSession">, path: string) {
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
    const finished = serve(runtime, socket).catch(() => {
      socket.destroy();
    });
    streams.set(socket, finished);
    socket.once("close", () => streams.delete(socket));
  });
  listener.maxConnections = 128;
  listener.listen(path);
  await once(listener, "listening");
  return {
    async close() {
      const closed = once(listener, "close");
      listener.close();
      for (const stream of streams.keys()) stream.destroy();
      await Promise.all([closed, ...streams.values()]);
    },
  };
}
