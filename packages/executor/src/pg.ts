import type { EventEmitter } from "node:events";
import { once } from "node:events";
import { createRequire } from "node:module";
import net from "node:net";
import tls from "node:tls";
import type { ClientConfig, FieldDef, Client as PgClient, Query as PgQuery, QueryConfig } from "pg";
import type {
  CancelOutcome,
  Executor,
  ExecutorConfig,
  FailureKind,
  Field,
  RunOutcome,
  RunRequest,
} from "./contract.ts";

// The client module, never the package root: the root swaps in the native driver when
// NODE_PG_FORCE_NATIVE is set, and every guarantee here is written for the JavaScript client.
const Client: typeof PgClient = createRequire(import.meta.url)("pg/lib/client.js");
const Query = (Client as unknown as { Query: typeof PgQuery }).Query;

// Present at runtime in the pinned pg, missing from @types/pg.
type Session = PgClient & {
  processID: number | null;
  secretKey: number | null;
  connectionParameters: { query_timeout: number };
};
type SessionConfig = ClientConfig & { replication: string };
type StatementConfig = QueryConfig & { queryMode: "extended"; rowMode: "array" };
type Row = (string | null)[];

const MAX_TIMER_MS = 2 ** 31 - 1;
// Leaves the server's own statement_timeout time to answer before the client gives up.
const GUARD_MARGIN_MS = 1_000;
const SSL_REQUEST = 80877103;
const CANCEL_REQUEST = 80877102;

const INVALID = "The run request is invalid.";
const CLOSED = "The executor is closed.";
const REUSED = "This attempt has already run.";
const EXPIRED = "The attempt expired.";
const STOPPED = "The run was stopped.";
const TIMED_OUT = "The statement timed out.";
const CONNECT_TIMED_OUT = "The connection timed out.";
const LOST = "The connection was lost.";
const ENCODING = "The server changed the client encoding.";
const PROTOCOL = "The server sent an invalid response.";
const CONNECT_FAILED = "The connection failed.";
const CANCEL_FAILED = "The stop request could not be sent.";

interface Settings {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  connectTimeoutMs: number;
  applicationName: string;
  secureContext: tls.SecureContext | undefined;
}

interface Run {
  phase: "setup" | "running" | "cleanup";
  // A stop applied to this attempt: during setup, or a CancelRequest its socket accepted.
  stopped: boolean;
  // The write of a CancelRequest still in flight, so an interruption waits to learn its cause.
  stopping?: Promise<void>;
  // The one cancel in flight for this attempt; a second call joins it.
  cancelling?: Promise<CancelOutcome>;
  cancelGuard?: NodeJS.Timeout;
  forced?: "cap" | "guard" | "close" | "cancel";
  socket: net.Socket;
  session: Session;
  peer: { address: string; port: number } | null;
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && !value.includes("\u0000") && value.isWellFormed();
const isFilled = (value: unknown): value is string => isText(value) && value.length > 0;
const isInteger = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

function invalidConfig(field: string): never {
  throw new TypeError(`Invalid executor config: ${field}.`);
}

function readConfig(config: ExecutorConfig): Settings {
  const { host, port, database, user, password, tls: tlsConfig, connectTimeoutMs } = config;
  const applicationName = config.applicationName ?? "gatekeeper";
  // pg dials a host starting with "/" as a Unix socket, which the cancel path cannot follow.
  if (!isFilled(host) || host.startsWith("/")) invalidConfig("host");
  if (!isInteger(port, 1, 65535)) invalidConfig("port");
  if (!isFilled(database)) invalidConfig("database");
  if (!isFilled(user)) invalidConfig("user");
  if (!isText(password)) invalidConfig("password");
  if (!isFilled(applicationName)) invalidConfig("applicationName");
  // 0 would disable pg's connect timer.
  if (!isInteger(connectTimeoutMs, 1, MAX_TIMER_MS)) invalidConfig("connectTimeoutMs");
  let secureContext: tls.SecureContext | undefined;
  if (tlsConfig?.mode === "verify-full") {
    if (tlsConfig.ca !== undefined && !isFilled(tlsConfig.ca)) invalidConfig("tls");
    // Explicit roots, so NODE_EXTRA_CA_CERTS or the system store cannot widen what is trusted.
    secureContext = tls.createSecureContext({ ca: tlsConfig.ca ?? [...tls.rootCertificates] });
  } else if (tlsConfig?.mode !== "disable") {
    invalidConfig("tls");
  }
  return { host, port, database, user, password, connectTimeoutMs, applicationName, secureContext };
}

// Each field is read once into a plain copy, and only the copy is checked and used: a getter or
// a proxy cannot show one value to the check and another to the run.
function readRequest(input: unknown): RunRequest | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const { attemptId, sql, access, deadline, timeoutMs, maxRows, maxBytes } = input as Record<
    keyof RunRequest,
    unknown
  >;
  const valid =
    isFilled(attemptId) &&
    isFilled(sql) &&
    access === "read" &&
    typeof deadline === "number" &&
    Number.isFinite(deadline) &&
    // statement_timeout takes milliseconds up to INT_MAX.
    isInteger(timeoutMs, 0, MAX_TIMER_MS) &&
    isInteger(maxRows, 1, Number.MAX_SAFE_INTEGER) &&
    isInteger(maxBytes, 1, Number.MAX_SAFE_INTEGER);
  return valid ? { attemptId, sql, access, deadline, timeoutMs, maxRows, maxBytes } : undefined;
}

const failure = (
  kind: FailureKind,
  message: string,
  dispatched: boolean,
  code?: string,
): RunOutcome => ({ ok: false, kind, message, dispatched, ...(code ? { code } : {}) });

// A server ErrorResponse; a Node socket error also has a `code`, but never a severity.
function sqlState(error: unknown): string | undefined {
  const e = error as { severity?: unknown; code?: unknown } | null;
  return typeof e?.severity === "string" && typeof e.code === "string" ? e.code : undefined;
}

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

const fieldsOf = (defs: FieldDef[]): Field[] =>
  defs.map((def) => ({ name: def.name, typeOid: def.dataTypeID }));

const sizeOf = (row: Row) =>
  row.reduce((total, cell) => total + (cell === null ? 0 : Buffer.byteLength(cell)), 0);

function packet(...words: number[]): Buffer {
  const buffer = Buffer.alloc(4 * (words.length + 1));
  buffer.writeInt32BE(buffer.length, 0);
  // pg reads the backend key as a signed int32; writing it back the same way keeps every bit.
  for (const [i, word] of words.entries()) buffer.writeInt32BE(word, 4 * (i + 1));
  return buffer;
}

// The identity pg checks for a run: SNI only for a DNS name, the IP SAN for an address.
const serverIdentity = (host: string) => (net.isIP(host) ? { host } : { host, servername: host });

export function createPgExecutor(config: ExecutorConfig): Executor {
  const settings = readConfig(config);
  const claimed = new Set<string>();
  const runs = new Map<string, Run>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const done = () => pending.delete(work);
    work.then(done, done);
    return work;
  };

  const sessionConfig = (socket: net.Socket): SessionConfig => ({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    // A function, so pg never falls back to PGPASSWORD or a password file, even for "".
    password: () => settings.password,
    ssl: settings.secureContext
      ? { secureContext: settings.secureContext, rejectUnauthorized: true }
      : false,
    sslnegotiation: "postgres",
    application_name: settings.applicationName,
    // pg reads PG<NAME> for any empty value, so these two are set to keep the environment out.
    // The idle limit ends a transaction a lost link left open. It is a session setting because
    // a SET LOCAL value is undone when the transaction aborts, which is when it matters most.
    options: "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=5000",
    replication: "false",
    connectionTimeoutMillis: settings.connectTimeoutMs,
    types: { getTypeParser: () => (value: string) => value } as unknown as ClientConfig["types"],
    stream: () => socket,
  });

  function force(run: Run, reason?: Run["forced"]) {
    run.forced ??= reason;
    run.session.connection.stream.destroy();
    run.socket.destroy();
  }

  function cancelBackend(run: Run): Promise<CancelOutcome> {
    const { processID, secretKey } = run.session;
    if (!run.peer || processID === null || secretKey === null) {
      return Promise.resolve({ kind: "error", message: CANCEL_FAILED });
    }
    if (!run.cancelling) {
      run.cancelling = track(sendCancel(run, processID, secretKey));
      void run.cancelling.then(() => {
        run.cancelling = undefined;
      });
    }
    return run.cancelling;
  }

  async function abandon(run: Run, reason: "cap" | "guard" | "close") {
    run.forced ??= reason;
    if (run.phase === "running" && !run.stopped) {
      // Stop consuming rows while the cancel travels on its separate connection.
      run.session.connection.stream.pause();
      await cancelBackend(run);
    }
    force(run);
  }

  async function execute(request: RunRequest): Promise<RunOutcome> {
    const socket = new net.Socket();
    socket.setKeepAlive(true, 15_000);
    const session = new Client(sessionConfig(socket)) as Session;
    // The pinned driver replaces a zero config option with pg.defaults.query_timeout.
    session.connectionParameters.query_timeout = 0;
    const run: Run = { phase: "setup", stopped: false, socket, session, peer: null };
    runs.set(request.attemptId, run);
    let connected = false;
    let serverVersion = 0;
    let encodingChanged = false;
    // Whatever the driver does with a call's callback, a closed socket ends every wait below.
    const socketClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    // pg emits `error` on the client for a dead socket or a server error while no query runs.
    // Outcomes come from the pending call; unhandled, the event would end the process.
    session.on("error", () => {});
    // pg decodes UTF-8 whatever the server reports, so another encoding means garbled text.
    session.connection.on(
      "parameterStatus",
      (message: { parameterName: string; parameterValue: string }) => {
        if (message.parameterName === "server_version")
          serverVersion = Number.parseInt(message.parameterValue, 10);
        if (message.parameterName === "client_encoding" && message.parameterValue !== "UTF8") {
          encodingChanged = true;
        }
      },
    );
    // Read before TLS wraps the socket: the cancel dials this peer, never the name again.
    socket.once("connect", () => {
      if (socket.remoteAddress && socket.remotePort) {
        run.peer = { address: socket.remoteAddress, port: socket.remotePort };
      }
    });
    let guard = setTimeout(
      () => void abandon(run, "guard"),
      Math.min(settings.connectTimeoutMs + request.timeoutMs + GUARD_MARGIN_MS, MAX_TIMER_MS),
    );

    const setupFailure = (error?: unknown): RunOutcome => {
      if (run.forced === "close") return failure("refused", CLOSED, false);
      if (run.stopped) return failure("cancelled", STOPPED, false);
      if (run.forced === "guard") return failure("connection", CONNECT_TIMED_OUT, false);
      // Only the server's own error is passed on: the runtime's text names addresses and
      // certificates.
      const code = sqlState(error);
      return failure(
        "connection",
        code ? messageOf(error, CONNECT_FAILED) : CONNECT_FAILED,
        false,
        code,
      );
    };

    const afterDispatch = async (error: unknown): Promise<RunOutcome> => {
      if (encodingChanged) return failure("connection", ENCODING, true);
      const code = sqlState(error);
      if (run.forced === "close") return failure("connection", CLOSED, true, code);
      if (code === "57014" || run.forced === "guard") {
        await run.stopping;
        return run.stopped
          ? failure("cancelled", STOPPED, true, code)
          : failure("timeout", TIMED_OUT, true, code);
      }
      if (code) return failure("database", messageOf(error, "The statement failed."), true, code);
      return failure("connection", LOST, true);
    };

    const dispatch = () =>
      new Promise<RunOutcome>((resolve) => {
        const rows: Row[] = [];
        let shape: FieldDef[] = [];
        let bytes = 0;
        const query = new Query({
          text: request.sql,
          queryMode: "extended",
          rowMode: "array",
        } as StatementConfig);
        query.on("row", (row: Row, result) => {
          if (run.forced) return;
          if (result) shape = result.fields;
          const size = sizeOf(row);
          // A cap is reached only by a row that would go past it, so exactly maxRows is complete.
          if (rows.length >= request.maxRows || bytes + size > request.maxBytes) {
            resolve(
              abandon(run, "cap").then(() =>
                encodingChanged
                  ? failure("connection", ENCODING, true)
                  : { ok: true, fields: fieldsOf(shape), rows, truncated: true },
              ),
            );
            return;
          }
          rows.push(row);
          bytes += size;
        });
        // The statement completes exactly once, by CommandComplete or EmptyQueryResponse: the
        // driver reports success on ReadyForQuery alone.
        let completions = 0;
        const completed = () => {
          completions++;
        };
        session.connection.on("commandComplete", completed);
        session.connection.on("emptyQuery", completed);
        query.on("end", (result: unknown) => {
          const one = result as { fields?: unknown } | null;
          if (completions !== 1 || Array.isArray(result) || !Array.isArray(one?.fields)) {
            resolve(failure("connection", PROTOCOL, true));
          } else if (encodingChanged) {
            resolve(failure("connection", ENCODING, true));
          } else {
            resolve({ ok: true, fields: fieldsOf(one.fields), rows, truncated: false });
          }
        });
        // A server error is named by what follows it: ReadyForQuery for an ordinary error, the
        // session closing for one that ended the session. The severity text cannot say: the
        // driver keeps only its localized form.
        let serverError: unknown;
        const failed = (error: unknown) => {
          if (sqlState(error) === undefined) resolve(afterDispatch(error));
          else serverError ??= error;
        };
        query.on("error", failed);
        session.connection.on("errorMessage", failed);
        session.connection.on("readyForQuery", () => {
          if (serverError !== undefined) resolve(afterDispatch(serverError));
        });
        void socketClosed.then(() => {
          if (serverError !== undefined && !run.forced) {
            const code = sqlState(serverError);
            resolve(failure("connection", messageOf(serverError, LOST), true, code));
          } else {
            // A forced end keeps the kind of what the executor did, and the code of an error the
            // server had already sent.
            resolve(afterDispatch(serverError));
          }
        });
        if (!request.timeoutMs) clearTimeout(guard);
        run.phase = "running";
        session.query(query);
      });

    const settle = async (): Promise<RunOutcome> => {
      try {
        await session.connect();
        connected = true;
        const { timeoutMs } = request;
        const limit = timeoutMs
          ? `; SELECT pg_catalog.set_config('statement_timeout', '${timeoutMs}', true) FROM pg_catalog.current_setting('statement_timeout') AS configured(v) WHERE pg_catalog.texteq(v, '0') OR pg_catalog.interval_gt(v::pg_catalog.interval, '${timeoutMs}ms')`
          : "";
        await session.query(`BEGIN TRANSACTION READ ONLY${limit}`);
        if (serverVersion >= 14) {
          // A platform that rejects the setting must still have a usable transaction.
          try {
            await session.query(
              "SAVEPOINT gatekeeper_check; SET LOCAL client_connection_check_interval = 2000; RELEASE SAVEPOINT gatekeeper_check",
            );
          } catch (error) {
            const code = sqlState(error);
            if (!code || !/^[A-Z0-9]{5}$/.test(code) || code.startsWith("08")) throw error;
            await session.query(
              "ROLLBACK TO SAVEPOINT gatekeeper_check; RELEASE SAVEPOINT gatekeeper_check",
            );
          }
        }
      } catch (error) {
        return setupFailure(error);
      }
      // One synchronous step from these checks to the hand-off: no stop or expiry slips between.
      if (run.forced) return setupFailure();
      if (run.stopped) return failure("cancelled", STOPPED, false);
      if (encodingChanged) return failure("connection", ENCODING, false);
      if (Date.now() >= request.deadline) return failure("refused", EXPIRED, false);
      return dispatch();
    };

    const outcome = await settle();
    run.phase = "cleanup";
    clearTimeout(run.cancelGuard);
    if (!request.timeoutMs) {
      guard = setTimeout(() => force(run), settings.connectTimeoutMs);
    }
    // Nothing from here on changes the outcome; a failure only forces the socket closed.
    if (connected && !socket.destroyed) {
      try {
        const cleanup = async () => {
          // Awaited, so the run answers only once the server ended the transaction.
          await session.query("ROLLBACK");
          await session.end();
        };
        await Promise.race([cleanup(), socketClosed]);
      } catch {
        force(run);
      }
    } else {
      force(run);
    }
    await socketClosed;
    clearTimeout(guard);
    runs.delete(request.attemptId);
    return outcome;
  }

  async function sendCancel(
    run: Run,
    processID: number,
    secretKey: number,
  ): Promise<CancelOutcome> {
    const peer = run.peer!;
    const raw = net.connect({ host: peer.address, port: peer.port });
    let socket: net.Socket = raw;
    // One way out of every wait below: the awaited event, an error, a close before it, or the
    // deadline, which settles the wait itself.
    let abort!: (error: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      abort = reject;
    });
    aborted.catch(() => {});
    const until = (emitter: EventEmitter, event: string) =>
      Promise.race([once(emitter, event), aborted]);
    const timer = setTimeout(
      () => abort(new Error(CANCEL_FAILED)),
      Math.min(2000, settings.connectTimeoutMs),
    );
    raw.on("error", abort);
    raw.once("close", () => abort(new Error(CANCEL_FAILED)));
    let settle: (accepted: boolean) => void = () => {};
    try {
      await until(raw, "connect");
      if (settings.secureContext) {
        raw.write(packet(SSL_REQUEST));
        const [answer] = (await until(raw, "data")) as [Buffer];
        // Exactly one byte: anything after it would be read as if it had come over TLS.
        if (answer.length !== 1 || answer[0] !== 0x53) throw new Error(CANCEL_FAILED);
        const secure = tls.connect({
          socket: raw,
          ...serverIdentity(settings.host),
          secureContext: settings.secureContext,
          rejectUnauthorized: true,
        });
        secure.on("error", abort);
        socket = secure;
        await until(secure, "secureConnect");
        if (!secure.authorized) throw new Error(CANCEL_FAILED);
      }
      // A CancelRequest stops whatever the backend runs now, so never once the statement is done.
      if (run.phase !== "running") return { kind: "notFound" };
      // The run is marked stopped in the same step that settles the wait an interruption makes
      // to name its cause. The first of the write's completion, an error, a close or the
      // deadline settles it, so a callback arriving after a failure cannot mark the run.
      const accepted = new Promise<boolean>((resolve) => {
        let settled = false;
        settle = (ok) => {
          if (settled) return;
          settled = true;
          if (ok && !run.forced) run.stopped = true;
          resolve(ok);
        };
      });
      run.stopping = accepted.then(() => undefined);
      aborted.catch(() => settle(false));
      socket.write(packet(CANCEL_REQUEST, processID, secretKey), (error) => settle(!error));
      if (!(await accepted)) throw new Error(CANCEL_FAILED);
      socket.end();
      await aborted.catch(() => {});
      return { kind: "sent" };
    } catch {
      return { kind: "error", message: CANCEL_FAILED };
    } finally {
      settle(false);
      clearTimeout(timer);
      socket.destroy();
      raw.destroy();
    }
  }

  return {
    async run(input) {
      if (closed) return failure("refused", CLOSED, false);
      const request = readRequest(input);
      if (!request) return failure("refused", INVALID, false);
      // Reading the request ran the caller's code, which may have closed the executor.
      if (closed) return failure("refused", CLOSED, false);
      if (claimed.has(request.attemptId)) return failure("refused", REUSED, false);
      claimed.add(request.attemptId);
      return track(execute(request));
    },

    async cancel(request) {
      const attemptId = (request as { attemptId?: unknown } | null)?.attemptId;
      const run = typeof attemptId === "string" ? runs.get(attemptId) : undefined;
      if (!run || run.phase === "cleanup") return { kind: "notFound" };
      if (run.phase === "setup") {
        run.stopped = true;
        force(run);
        return { kind: "sent" };
      }
      // Start before dialing. A hung cancel or a later retry cannot extend this wait.
      run.cancelGuard ??= setTimeout(() => force(run, "cancel"), 3000);
      return cancelBackend(run);
    },

    async close() {
      closed = true;
      for (const run of runs.values()) void abandon(run, "close");
      while (pending.size > 0) await Promise.allSettled(pending);
    },
  };
}
