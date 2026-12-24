// Test support only: a loopback peer that speaks just enough of the PostgreSQL protocol to show
// what the executor puts on the wire, and certificates made for one test run.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { promisify } from "node:util";

const SSL_REQUEST = 80877103;
const CANCEL_REQUEST = 80877102;

export const statementLimit = (ms: number) =>
  `SELECT pg_catalog.set_config('statement_timeout', '${ms}', true) FROM pg_catalog.current_setting('statement_timeout') AS configured(v) WHERE pg_catalog.texteq(v, '0') OR pg_catalog.interval_gt(v::pg_catalog.interval, '${ms}ms')`;

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const cstring = (value: string) => Buffer.from(`${value}\u0000`, "utf8");

function message(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, "latin1"), int32(body.length + 4), body]);
}

export const backend = {
  ready: (status: "I" | "T" | "E") => message("Z", Buffer.from(status, "latin1")),
  parameterStatus: (name: string, value: string) => message("S", cstring(name), cstring(value)),
  commandComplete: (tag: string) => message("C", cstring(tag)),
  parseComplete: () => message("1"),
  bindComplete: () => message("2"),
  emptyQuery: () => message("I"),
  noData: () => message("n"),
  // [name, type OID] per column, text format.
  rowDescription: (columns: [string, number][]) =>
    message(
      "T",
      int16(columns.length),
      ...columns.map(([name, oid]) =>
        Buffer.concat([
          cstring(name),
          int32(0),
          int16(0),
          int32(oid),
          int16(-1),
          int32(-1),
          int16(0),
        ]),
      ),
    ),
  dataRow: (cells: (string | null)[]) =>
    message(
      "D",
      int16(cells.length),
      ...cells.map((cell) =>
        cell === null
          ? int32(-1)
          : Buffer.concat([int32(Buffer.byteLength(cell)), Buffer.from(cell, "utf8")]),
      ),
    ),
  error: (code: string, text: string, severity = "ERROR") =>
    message(
      "E",
      Buffer.from("S"),
      cstring(severity),
      Buffer.from("V"),
      cstring(severity),
      Buffer.from("C"),
      cstring(code),
      Buffer.from("M"),
      cstring(text),
      Buffer.from([0]),
    ),
};

// The answer to one extended-protocol statement: the rows of `select 'value'` by default.
export const rowsReply = (columns: [string, number][], rows: (string | null)[][], status = "T") => [
  backend.parseComplete(),
  backend.bindComplete(),
  backend.rowDescription(columns),
  ...rows.map(backend.dataRow),
  backend.commandComplete(`SELECT ${rows.length}`),
  backend.ready(status as "T"),
];

class Reader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private wake: (() => void) | undefined;

  constructor(socket: Duplex, first?: Buffer) {
    if (first) this.buffer = first;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake?.();
    });
    socket.on("close", () => {
      this.ended = true;
      this.wake?.();
    });
  }

  async take(length: number): Promise<Buffer | null> {
    while (this.buffer.length < length) {
      if (this.ended) return null;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  async untyped(): Promise<Buffer | null> {
    const length = await this.take(4);
    return length && this.take(length.readInt32BE() - 4);
  }

  async typed(): Promise<{ type: string; body: Buffer } | null> {
    const head = await this.take(5);
    if (!head) return null;
    const body = await this.take(head.readInt32BE(1) - 4);
    return body && { type: head.toString("latin1", 0, 1), body };
  }
}

export interface Seen {
  index: number;
  sslRequested: boolean;
  tls: boolean;
  servername: string | false | null | undefined;
  startup?: Record<string, string>;
  password?: string;
  simple: string[];
  parsed: string[];
  // Every frontend message after startup, in order: "Q:<sql>", "P:<sql>", or its type letter.
  messages: string[];
  cancel?: { processID: number; secretKey: number };
  closed: Promise<void>;
}

export interface Reply {
  send(...messages: Buffer[]): void;
  destroy(): void;
}

export interface FakeOptions {
  serverVersion?: string;
  // Answers an SSLRequest with S and this certificate, without it with N; "close" closes the
  // connection unanswered and "stall" never answers.
  tls?: (index: number) => { key: string; cert: string } | "close" | "stall" | undefined;
  backendKey?: { processID: number; secretKey: number };
  // Answering false ends the connection there, after anything sent through `reply`.
  beforeAuth?: (seen: Seen, reply: Reply) => unknown;
  onStatement?: (sql: string, reply: Reply, seen: Seen) => Promise<void> | void;
  onSimple?: (sql: string, reply: Reply, seen: Seen) => Promise<void> | void;
  onCancel?: (seen: Seen) => void;
  finishCancel?: boolean;
}

export interface Fake {
  port: number;
  connections: Seen[];
  close(): Promise<void>;
}

const defaultStatement = (_sql: string, reply: Reply) =>
  reply.send(...rowsReply([["value", 25]], [["1"]]));

const defaultSimple = (sql: string, reply: Reply) =>
  reply.send(
    ...sql.split(";").map(() => backend.commandComplete("OK")),
    backend.ready(sql.startsWith("ROLLBACK") ? "I" : "T"),
  );

async function upgrade(raw: net.Socket, credentials: { key: string; cert: string }) {
  const server = tls.createServer(credentials);
  const secured = once(server, "secureConnection") as Promise<[tls.TLSSocket]>;
  const refused = once(server, "tlsClientError").then(() => null);
  server.emit("connection", raw);
  const result = await Promise.race([secured.then(([socket]) => socket), refused]);
  server.close();
  return result;
}

export async function startFake(options: FakeOptions = {}): Promise<Fake> {
  const connections: Seen[] = [];
  const sockets = new Set<net.Socket>();
  const backendKey = options.backendKey ?? { processID: 4242, secretKey: 1234 };

  async function serve(raw: net.Socket, seen: Seen) {
    const [first] = (await once(raw, "data")) as [Buffer];
    let socket: Duplex = raw;
    let reader: Reader;
    if (first.length === 8 && first.readInt32BE(4) === SSL_REQUEST) {
      seen.sslRequested = true;
      const credentials = options.tls?.(seen.index);
      if (credentials === "stall") return;
      if (credentials === "close") return raw.end();
      if (!credentials) {
        raw.write("N");
        reader = new Reader(raw);
      } else {
        raw.write("S");
        const secure = await upgrade(raw, credentials);
        if (!secure) return raw.destroy();
        secure.on("error", () => {});
        seen.tls = true;
        seen.servername = secure.servername;
        socket = secure;
        reader = new Reader(secure);
      }
    } else {
      reader = new Reader(raw, first);
    }
    const packet = await reader.untyped();
    if (!packet) return;
    if (packet.readInt32BE(0) === CANCEL_REQUEST) {
      seen.cancel = { processID: packet.readInt32BE(4), secretKey: packet.readInt32BE(8) };
      options.onCancel?.(seen);
      if (options.finishCancel) return socket.end();
      // Left open until the client ends its side, so the close comes after the client is done.
      return;
    }
    const fields = packet.toString("utf8", 4).split("\u0000");
    seen.startup = {};
    for (let i = 0; fields[i]; i += 2) seen.startup[fields[i]!] = fields[i + 1]!;
    const reply: Reply = {
      send: (...messages) => socket.write(Buffer.concat(messages)),
      destroy: () => socket.destroy(),
    };
    if ((await options.beforeAuth?.(seen, reply)) === false) return socket.end();
    reply.send(message("R", int32(3)));
    const password = await reader.typed();
    if (!password) return;
    seen.password = password.body.toString("utf8", 0, password.body.length - 1);
    reply.send(
      message("R", int32(0)),
      backend.parameterStatus("client_encoding", "UTF8"),
      ...(options.serverVersion
        ? [backend.parameterStatus("server_version", options.serverVersion)]
        : []),
      message("K", int32(backendKey.processID), int32(backendKey.secretKey)),
      backend.ready("I"),
    );
    let statement = "";
    for (;;) {
      const next = await reader.typed();
      if (!next) return socket.end();
      if (next.type === "Q") {
        const sql = next.body.toString("utf8", 0, next.body.length - 1);
        seen.messages.push(`Q:${sql}`);
        seen.simple.push(sql);
        if (sql.startsWith("SELECT pg_catalog.set_config('statement_timeout'"))
          reply.send(backend.rowDescription([["set_config", 25]]));
        await (options.onSimple ?? defaultSimple)(sql, reply, seen);
      } else if (next.type === "P") {
        const [, text] = next.body.toString("utf8").split("\u0000");
        statement = text!;
        seen.messages.push(`P:${statement}`);
        seen.parsed.push(statement);
      } else {
        seen.messages.push(next.type);
      }
      if (next.type === "X") return socket.end();
      if (next.type === "S") {
        await (options.onStatement ?? defaultStatement)(statement, reply, seen);
      }
    }
  }

  const server = net.createServer((raw) => {
    sockets.add(raw);
    raw.on("error", () => {});
    const closed = new Promise<void>((resolve) => raw.once("close", () => resolve()));
    const seen: Seen = {
      index: connections.length,
      sslRequested: false,
      tls: false,
      servername: undefined,
      simple: [],
      parsed: [],
      messages: [],
      closed,
    };
    connections.push(seen);
    serve(raw, seen).catch(() => raw.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as net.AddressInfo).port,
    connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  };
}

const run = promisify(execFile);

export interface Certificates {
  // Trusted by the tests.
  ca: string;
  // A CA nothing was signed with.
  otherCa: string;
  // Both signed by `ca`: one for 127.0.0.1, one for localhost and my_db.example.com.
  forIp: { key: string; cert: string };
  forName: { key: string; cert: string };
}

const CA_CONFIG = (name: string) => `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${name}
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
`;

const LEAF_EXTENSIONS = (subjectAltName: string) => `basicConstraints = CA:FALSE
keyUsage = digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = ${subjectAltName}
`;

// Generated per run with the openssl command line, so no private key is ever committed.
export async function makeCertificates(): Promise<Certificates> {
  const dir = await mkdtemp(join(tmpdir(), "executor-tls-"));
  const openssl = (...args: string[]) => run("openssl", args, { cwd: dir });
  try {
    for (const name of ["ca", "other"]) {
      await writeFile(join(dir, `${name}.cnf`), CA_CONFIG(`executor test ${name}`));
      await openssl(
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.pem`,
        "-config",
        `${name}.cnf`,
        "-extensions",
        "v3_ca",
      );
    }
    await writeFile(join(dir, "leaf.cnf"), CA_CONFIG("executor test server"));
    await openssl(
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "leaf.key",
      "-out",
      "leaf.csr",
      "-config",
      "leaf.cnf",
    );
    for (const [name, san] of [
      ["ip", "IP:127.0.0.1"],
      ["name", "DNS:localhost,DNS:my_db.example.com"],
    ] as const) {
      await writeFile(join(dir, `${name}.ext`), LEAF_EXTENSIONS(san));
      await openssl(
        "x509",
        "-req",
        "-in",
        "leaf.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "2",
        "-out",
        `${name}.pem`,
        "-extfile",
        `${name}.ext`,
      );
    }
    const read = (file: string) => readFile(join(dir, file), "utf8");
    const key = await read("leaf.key");
    return {
      ca: await read("ca.pem"),
      otherCa: await read("other.pem"),
      forIp: { key, cert: await read("ip.pem") },
      forName: { key, cert: await read("name.pem") },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
