import { toUSVString } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Result } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { scanPg } from "../../sql/src/pg/parse.js";
import { MAX_WAIT_MS, WAIT_STEP_MS } from "./config.js";
import { finishMetadata, forget, requestMetadata, waitingMetadata } from "./metadata.js";
import { proposalFields, proposePermissions } from "./permissions.js";
import { changed, StaleDatabase } from "./preparation.js";
import {
  type AskBinding,
  LabelRequired,
  pollSession,
  submitTargeted,
  targetRefusal,
  visible,
} from "./queue.js";
import { schemaOff } from "./schema-payload.js";
import { announce, OPEN_STATES, queueTransaction, type StoreContext } from "./store/db.js";
import { feedbackSchema, proposeFeedback } from "./store/feedback.js";
import { cancel, getForSession, settleQueue } from "./store/requests.js";
import { getSession, setSessionLabel, upsertSession } from "./store/sessions.js";
import { type GatekeeperRequest, StoreError } from "./store/types.js";
import { toTicket } from "./ticket.js";

export const instructions =
  "Call set_session_label to describe your task in a few words. " +
  "A request can stay pending while Gatekeeper opens its connection. Keep waiting. If opening fails before dispatch, tell the user and do not propose it again until they ask. " +
  "Use the exact connection label as target. If you don't know it, ask. Never guess. Ask which connection to use before trying a suggested label. " +
  "Call get_connection_info first. If it says it is still waiting, call it again. Verify databaseName before preparing SQL, schema filters or permissions. Pass its databaseRef as database_ref. If the database or access changes, check again. Never attach a new reference to an old request. " +
  "Keep checking with poll_results or get_query_result while a query is pending, leased or executing. " +
  "For a failed poll entry or a lost reply, look up the original request_id with get_query_result while authorized. " +
  "Never repeat a change after uncertainty or reconnect. On execution_unknown, stop and ask the user to check the Audit Trail and the database.";

// SQLite text must round-trip exactly, including on an idempotent retry.
function exact(value: string) {
  return !value.includes("\0") && toUSVString(value) === value;
}

const single = "Provide one SQL statement.";
const request_id = z.string().min(1).refine(exact);
const target = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => exact(value) && !!value.trim())
  .describe(
    "The exact connection label. Include the tag and read-only protection when present, as in Billing (Prod, read-only). Leave out connection details and secrets.",
  );
const reference = z
  .string({
    required_error: "Call get_connection_info and verify the database before preparing a request.",
  })
  .uuid()
  .describe(
    "The databaseRef returned by get_connection_info in this session before preparing this request.",
  );
const wait_ms = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_MS)
  .optional()
  .describe(`Milliseconds to wait, up to ${MAX_WAIT_MS}. Omit for an immediate answer.`);

function fail(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function waitForDecision(ctx: StoreContext, ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    signal.throwIfAborted();
    const wake = () => {
      clearTimeout(timer);
      ctx.waiters.delete(wake);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    ctx.waiters.add(wake);
    signal.addEventListener("abort", wake);
  });
}

async function wait(
  ctx: StoreContext,
  sessionId: string,
  signal: AbortSignal,
  ms: number,
  ready: () => boolean,
  id?: string,
) {
  const deadline = performance.now() + ms;
  const wallDeadline = Date.now() + ms;
  // Recheck only the open tickets, never their payloads or the session history.
  const statement = ctx.db
    .prepare(`SELECT id FROM requests WHERE session_id = ? AND state IN ${OPEN_STATES}
      AND EXISTS (SELECT 1 FROM current_targets WHERE request_id = requests.id)
      AND (state != 'pending' OR expires_at > ?)`)
    .pluck();
  const open = () => new Set(statement.all(sessionId, ctx.now()));
  let current = open();
  const initial = id ? [id] : [...current];
  while (initial.length && ready()) {
    const remaining = Math.min(deadline - performance.now(), wallDeadline - Date.now());
    if (remaining <= 0 || initial.some((key) => !current.has(key))) return;
    await waitForDecision(ctx, Math.min(remaining, WAIT_STEP_MS), signal);
    signal.throwIfAborted();
    current = open();
  }
}

export function registerTools(
  server: McpServer,
  ctx: StoreContext,
  sessionId: string,
  registrationId: string,
  authorized: () => boolean,
  ask?: AskBinding,
) {
  const destination: { target?: typeof target; database_ref?: typeof reference } = ask
    ? {}
    : { target, database_ref: reference };
  let waits = 0;
  async function call(
    action: () => object | string,
    signal?: AbortSignal,
    ms?: number,
    id?: string,
  ) {
    try {
      if (!authorized()) return fail("Session unavailable.");
      upsertSession(ctx, { sessionId });
      if (signal) {
        // A session only needs one outstanding wait per open slot. Extra
        // calls still get a checkpoint without adding recurring reads.
        if (ms && waits < ctx.maxPending) {
          announce(ctx);
          waits++;
          try {
            await wait(ctx, sessionId, signal, ms, authorized, id);
          } finally {
            waits--;
          }
        }
        signal.throwIfAborted();
        if (!authorized()) return fail("Session unavailable.");
        // A read or cancellation can arrive before the first sweep after sleep.
        queueTransaction(ctx, () => settleQueue(ctx));
      }
      const result = action();
      if (typeof result === "string") return fail(result);
      if ("_meta" in result) return { content: [], _meta: result._meta as Result["_meta"] };
      return encode(result);
    } catch (error) {
      if (error instanceof StaleDatabase) return fail(changed);
      if (error instanceof StoreError) {
        if (error.code === "QUEUE_FULL") return fail("This session already has 32 open queries.");
        if (error.code === "IDEMPOTENCY_MISMATCH")
          return fail("This idempotency_key was already used for a different query.");
        if (error.code === "INVALID_STATE") return fail("This query cannot be cancelled.");
        if (error.code === "BLOCKED") return fail(single);
      } else if (!signal?.aborted) {
        console.error("[gatekeeper] tool call failed");
      }
      return fail("Request unavailable.");
    }
  }
  function encode(result: object) {
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  }
  const ticket = (request: GatekeeperRequest) => {
    const cutoff = ctx.now() - ctx.resultTtl + 1;
    if (
      request.withheld !== undefined &&
      request.result === null &&
      (request.state === "approved" || request.state === "failed")
    )
      return {
        requestId: request.id,
        state: "settled",
        terminal: { status: "settled", shared: false },
      };
    const reply = toTicket(request, cutoff);
    if (reply.terminal?.status === "cancelled")
      return {
        ...reply,
        terminal: { ...reply.terminal, reason: "The request was cancelled before it was sent." },
      };
    const sqlstate = (request.policy as { sqlstate?: string } | null)?.sqlstate;
    const message = (request.result as { databaseMessage?: string } | null)?.databaseMessage;
    if (
      ask &&
      request.withheld === false &&
      reply.terminal?.status === "failed" &&
      message &&
      request.decidedAt !== null &&
      request.decidedAt >= cutoff
    )
      reply.terminal.error = message;
    return reply.terminal?.status === "failed" && sqlstate
      ? { ...reply, terminal: { ...reply.terminal, sqlstate } }
      : reply;
  };
  server.registerTool(
    "set_session_label",
    {
      description: "Label this session. Leave out personal data, secrets and connection details.",
      inputSchema: { label: z.string().trim().min(1).max(200).refine(exact) },
    },
    ({ label }) =>
      call(() => {
        setSessionLabel(ctx, sessionId, label);
        return { ok: true };
      }),
  );
  server.registerTool(
    "submit_query",
    {
      description:
        "Propose one SQL statement on the target database. Auto mode may run eligible reads immediately. Every change needs individual approval. The user must confirm unparsed SQL. Only the user can arm a mode. Pass the returned requestId as request_id to get_query_result or cancel_query.",
      inputSchema: z
        .object({
          ...destination,
          sql: z.string().max(100_000).refine(exact),
          intent: z
            .string()
            .max(2000)
            .refine(exact)
            .optional()
            .describe("State the goal in one short sentence. Leave out personal data and secrets."),
          idempotency_key: z
            .string()
            .min(1)
            .max(200)
            .refine(exact)
            .optional()
            .describe(
              "Reuse this key to retrieve the same request within this session. After a reconnect, ask the user to check the Audit Trail before submitting again.",
            ),
        })
        .strict(),
    },
    ({ target: name, database_ref, sql, intent, idempotency_key }) =>
      call(() => {
        if (!getSession(ctx, sessionId)?.sessionLabel)
          return "Set a session label with set_session_label before proposing a query.";
        // A semicolon inside a literal is data. If scanning fails, PostgreSQL
        // still enforces the single statement limit on the extended protocol.
        const tokens = scanPg(sql)?.filter(({ t }) => t !== "ws" && t !== "comment");
        if (
          !sql.trim() ||
          (tokens &&
            (!tokens.length ||
              tokens[0].v === ";" ||
              tokens.slice(0, -1).some(({ v }) => v === ";")))
        )
          return single;
        try {
          const { request, created } = submitTargeted(ctx, registrationId, authorized, {
            sessionId,
            target: ask ?? target.parse(name),
            databaseRef: ask ? undefined : reference.parse(database_ref),
            sql,
            intent,
            idempotencyKey: idempotency_key,
          });
          return created ? ticket(request) : { _meta: { ticket: request.id } };
        } catch (error) {
          if (error instanceof LabelRequired) return { _meta: { unmatched: name } };
          throw error;
        }
      }),
  );
  server.registerTool(
    "poll_results",
    {
      description:
        "Check all open queries and up to 200 recent decisions in this session. If truncated, use get_query_result for older requests.",
      inputSchema: { wait_ms },
    },
    ({ wait_ms }, { signal }) => call(() => ({ _meta: { poll: true } }), signal, wait_ms),
  );
  server.registerTool(
    "get_query_result",
    {
      description:
        "Read by request_id. affectedRows counts changes, rowCount counts rows returned. Rows last 10 minutes. On rejection, reason is the user's note, if any. gatekeeperWarnings come from the app. ‘Database unavailable.’ hides the outcome, so a change may have run.",
      inputSchema: { request_id, wait_ms },
    },
    ({ request_id, wait_ms }, { signal }) =>
      call(() => ({ _meta: { ticket: request_id } }), signal, wait_ms, request_id),
  );
  server.registerTool(
    "cancel_query",
    {
      description: "Withdraw a pending or leased query you submitted.",
      inputSchema: { request_id },
    },
    ({ request_id }, { signal }) => call(() => ticket(cancel(ctx, request_id, sessionId)), signal),
  );
  async function metadata(
    name: string | AskBinding,
    signal: AbortSignal,
    filter?: { schema?: string; tables?: string[] },
    databaseRef?: string,
  ) {
    let id: string | undefined;
    try {
      if (!authorized()) return fail("Session unavailable.");
      upsertSession(ctx, { sessionId });
      signal.throwIfAborted();
      const expires = ctx.now() + MAX_WAIT_MS;
      id = requestMetadata(ctx, sessionId, registrationId, name, filter, databaseRef);
      announce(ctx);
      const deadline = performance.now() + MAX_WAIT_MS;
      while (authorized() && waitingMetadata(ctx, id) && performance.now() < deadline) {
        const remaining = deadline - performance.now();
        await waitForDecision(ctx, Math.min(remaining, WAIT_STEP_MS), signal);
        signal.throwIfAborted();
      }
      if (authorized() && performance.now() < deadline && ctx.now() < expires)
        return { content: [], _meta: { metadata: id } };
      if (authorized() && typeof name === "string" && !filter) {
        forget(ctx, id);
        // A refusal removes the grant. A bounded wait can end while the prompt or opening is live.
        if (
          ctx.db
            .prepare(`SELECT 1 FROM session_targets JOIN current_grants USING(generation)
          WHERE session_id=? AND registration_id=? AND label=? AND (allowed OR prompt_until>?)`)
            .get(sessionId, registrationId, name, ctx.now())
        )
          return fail(
            "Still waiting for access or the connection. Call get_connection_info again.",
          );
      }
    } catch (error) {
      if (error instanceof StaleDatabase) return fail(changed);
      // Session teardown can race the wait.
    }
    if (id && ctx.db.open) forget(ctx, id);
    if (!id && typeof name === "string" && authorized())
      return { content: [], _meta: { unmatched: name } };
    return fail("Database unavailable.");
  }
  if (!ask) {
    server.registerTool(
      "propose_feedback",
      {
        description:
          "Draft a bug report, feature idea or feedback about Gatekeeper for the person to review. Use plain text without hidden or formatting characters, including those in some emoji sequences. Avoid padding. Use single spaces in the title and at most one blank line between paragraphs. Never include connection names, SQL, results or anything about the person's databases. Leave out personal data and secrets. Do not report vulnerabilities here. Only the person can publish on GitHub.",
        inputSchema: feedbackSchema,
      },
      (input) =>
        call(() => proposeFeedback(ctx, registrationId, getSession(ctx, sessionId), input)),
    );
    server.registerTool(
      "propose_permissions",
      {
        description:
          "Propose up to 50 table or column settings on a database you can access. Use exact names. The user must accept the changes in Pending changes.",
        inputSchema: z.object({ target, database_ref: reference, ...proposalFields }).strict(),
      },
      ({ target, database_ref, reason, changes }) =>
        call(() =>
          proposePermissions(ctx, registrationId, target, reason, changes, sessionId, database_ref),
        ),
    );
    server.registerTool(
      "get_connection_info",
      {
        description:
          "Check databaseName, engine and default schema after access is granted. Verify the database before preparing each request. Pass databaseRef as database_ref.",
        inputSchema: z.object({ target }).strict(),
      },
      ({ target }, { signal }) => metadata(target, signal),
    );
  }
  server.registerTool(
    "get_schema",
    {
      description:
        "Read tables, columns, types and keys when Schema access is on. enum.values holds the labels of an enum column, or the values a CHECK lists for the column. Check enum.incomplete for a partial list. On insert, a required column needs a value and the database fills an automatic one. Use exact table names and pass the schema separately.",
      inputSchema: z
        .object({
          ...destination,
          schema: z.string().min(1).max(512).refine(exact).optional(),
          tables: z.array(z.string().min(1).max(512).refine(exact)).min(1).max(100).optional(),
        })
        .strict(),
    },
    ({ target: name, database_ref, ...filter }, { signal }) =>
      metadata(
        ask ?? target.parse(name),
        signal,
        filter,
        ask ? undefined : reference.parse(database_ref),
      ),
  );
  // The SDK validates and copies replies asynchronously. Carry just a reference
  // through validation so a withdrawal before transport.send still takes effect.
  return function finalize(result: Result) {
    try {
      const response = deliver(result);
      if (
        !ask &&
        authorized() &&
        Array.isArray(response.content) &&
        !response.content.some((item) => item.text === changed) &&
        ctx.db.prepare("SELECT 1 FROM database_notices WHERE session_id=?").get(sessionId)
      ) {
        return { ...response, content: [...response.content, { type: "text", text: changed }] };
      }
      return response;
    } finally {
      // Every reply passes here after its write, whatever the tool.
      announce(ctx);
    }
  };
  function deliver(result: Result) {
    const meta = result._meta;
    if (!meta) return result;
    try {
      if (!authorized()) return fail("Session unavailable.");
      if (typeof meta.unmatched === "string")
        return fail(targetRefusal(ctx, registrationId, meta.unmatched));
      if (typeof meta.metadata === "string") {
        const answer = finishMetadata(ctx, meta.metadata, sessionId, registrationId);
        if (answer?.end === "schemaOff" && authorized()) return fail(schemaOff);
        if (answer?.end === "failed")
          return fail("The connection failed. The request was not sent.");
        if (answer?.end === "cancelled")
          return fail("The request was cancelled before it was sent.");
        return answer && authorized() ? encode(answer) : fail("Database unavailable.");
      }
      if (!meta.poll && typeof meta.ticket !== "string") return result;
      // The reply reads the queue at handoff, when a proposal past its deadline has expired.
      queueTransaction(ctx, () => settleQueue(ctx));
      if (meta.poll) return encode(pollSession(ctx, sessionId));
      if (typeof meta.ticket !== "string") return result;
      const request = getForSession(ctx, meta.ticket, sessionId);
      const response = encode(ticket(visible(ctx, request, registrationId)));
      return authorized() ? response : fail("Session unavailable.");
    } catch {
      return fail("Request unavailable.");
    }
  }
}
