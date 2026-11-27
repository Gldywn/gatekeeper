import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PENDING_PER_SESSION,
  MAX_WAIT_MS,
  PAIRING_CODE_TTL_MS,
  PAIRING_IDLE_MS,
  RESULT_TTL_MS,
} from "./config.js";
import { connectionScopeKey } from "./connection.js";
import { createMcpServer, SERVER_INSTRUCTIONS } from "./mcp.js";
import { pairingUrl } from "./pairing.js";
import { RequestStore } from "./store.js";

// Codex only guarantees the first 512 characters of the MCP instructions field, so the
// whole waiting contract has to land inside that window.
const CODEX_INSTRUCTIONS_WINDOW = 512;
// The rule an agent must see even in a harness that truncates a long description.
const TURN_RULE_BUDGET = 400;

const SKILL = readFileSync(
  fileURLToPath(new URL("../../../skills/gatekeeper/SKILL.md", import.meta.url)),
  "utf8",
);

type ToolInfo = { name: string; description?: string; inputSchema: Record<string, unknown> };

let client: Client;
let tools: ToolInfo[];
let instructions: string | undefined;

const tool = (name: string): ToolInfo => {
  const found = tools.find((t) => t.name === name);
  if (!found) {
    throw new Error(`tool ${name} is not registered`);
  }
  return found;
};

const describeOf = (name: string): string => tool(name).description ?? "";

const waitMsDescription = (name: string): string => {
  const props = (
    tool(name).inputSchema as { properties?: Record<string, { description?: string }> }
  ).properties;
  return props?.wait_ms?.description ?? "";
};

function text(result: unknown): string {
  return ((result as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("");
}

beforeAll(async () => {
  const store = new RequestStore();
  // These read descriptions and wait bounds; the pairing gate is exercised on its own
  // store below, so get past it here.
  store.markPaired();
  const { server } = createMcpServer(store);
  client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  instructions = client.getInstructions();
  tools = (await client.listTools()).tools as ToolInfo[];
});

describe("server instructions", () => {
  it("reaches the client", () => {
    expect(instructions).toBe(SERVER_INSTRUCTIONS);
  });

  it("introduces itself with the package version", () => {
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(client.getServerVersion()?.version).toBe(version);
  });

  it("states the whole waiting contract within Codex's guaranteed window", () => {
    const window = SERVER_INSTRUCTIONS.slice(0, CODEX_INSTRUCTIONS_WINDOW);
    expect(window).toContain("set_session_label first");
    expect(window).toContain(`${MAX_WAIT_MS} ms at most`);
    expect(window).toContain("returns your queries still pending");
    expect(window).toContain("Never end your turn");
    expect(window).toContain("approved, rejected, failed, expired or cancelled");
  });

  it("warns that run_query can return still-pending too", () => {
    expect(SERVER_INSTRUCTIONS).toContain("run_query can return still-pending");
  });
});

describe("tool descriptions", () => {
  it("tells the agent a bounded wait is a checkpoint, not an answer", () => {
    for (const name of ["get_query_result", "poll_results"]) {
      const description = describeOf(name);
      expect(description, name).toContain(`${MAX_WAIT_MS} at most`);
      expect(description, name).toContain("call again to keep waiting");
      expect(description, name).toContain("never end your turn");
    }
  });

  it("carries the same contract on the wait_ms parameter itself", () => {
    for (const name of ["get_query_result", "poll_results"]) {
      const description = waitMsDescription(name);
      expect(description, name).toContain(`${MAX_WAIT_MS} at most`);
      expect(description, name).toContain("rejected, not clamped");
      expect(description, name).toContain("call again to keep waiting");
    }
  });

  it("warns that run_query can return a still-pending proposal", () => {
    const description = describeOf("run_query");
    expect(description).toContain(`waits up to ${MAX_WAIT_MS / 1000} seconds`);
    expect(description).toContain("non-terminal state");
    expect(description).toContain("neither the result nor a refusal");
    // run_query submits internally, so it hits the same session-label gate.
    expect(description).toContain("call set_session_label first");
  });

  it("puts the never-end-your-turn rule early in submit_query", () => {
    const description = describeOf("submit_query");
    expect(description).toContain("never end your turn");
    expect(description.indexOf("never end your turn")).toBeLessThan(TURN_RULE_BUDGET);
  });

  it("states the backpressure and freshness limits an agent cannot guess", () => {
    expect(describeOf("submit_query")).toContain(`${MAX_PENDING_PER_SESSION} in flight`);
    expect(describeOf("get_query_result")).toContain(
      `stripped about ${RESULT_TTL_MS / 60_000} minutes`,
    );
  });

  it("points at the dead-channel exit from the wait loop", () => {
    expect(describeOf("get_connection_info")).toContain("connected: false");
    expect(describeOf("get_connection_info")).toContain("no approval can arrive");
  });
});

describe("the wait bound the descriptions promise", () => {
  it("rejects a wait_ms above the cap instead of clamping it", async () => {
    const res = (await client.callTool({
      name: "get_query_result",
      arguments: { request_id: "req_nonexistent", wait_ms: MAX_WAIT_MS + 1 },
    })) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Input validation error");
    expect(res.content[0].text).toContain("wait_ms");
    expect(res.content[0].text).toContain(String(MAX_WAIT_MS));
  });

  it("accepts a wait_ms at the cap", async () => {
    // This session proposed nothing, so the wait has no open query to sit on and
    // returns at once; it exercises schema acceptance, not the wait itself.
    const res = (await client.callTool({
      name: "poll_results",
      arguments: { wait_ms: MAX_WAIT_MS },
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
  });
});

describe("the skill", () => {
  it("documents every registered tool", () => {
    for (const t of tools) {
      expect(SKILL, t.name).toContain(`\`${t.name}(`);
    }
  });

  it("states the wait bound the server actually enforces", () => {
    expect(SKILL).toContain(`${MAX_WAIT_MS} is the maximum the server accepts`);
  });
});

// One minimal call per tool. A tool missing from this map fails the coverage check
// below, so a new tool cannot ship without a decision about the pairing gate.
const CALLS: Record<string, Record<string, unknown>> = {
  submit_query: { sql: "SELECT 1" },
  get_query_result: { request_id: "req_x" },
  poll_results: {},
  cancel_query: { request_id: "req_x" },
  get_connection_info: {},
  get_schema: {},
  run_query: { sql: "SELECT 1" },
  set_session_label: { label: "audit" },
};

describe("pairing", () => {
  let store: RequestStore;
  let paired: Client;
  let opened: string[];
  // Whether this process may open a tab yet, as the broker owner may only after a failover.
  let canOpen: boolean;

  async function connect(options?: ConstructorParameters<typeof Client>[1]): Promise<Client> {
    const { server } = createMcpServer(store, undefined, (url) => {
      if (canOpen) opened.push(url);
      return canOpen;
    });
    const connected = new Client({ name: "test-harness", version: "0" }, options);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), connected.connect(clientSide)]);
    return connected;
  }

  beforeEach(() => {
    store = new RequestStore();
    opened = [];
    canOpen = true;
  });

  afterEach(async () => {
    await paired?.close();
    store.close();
  });

  // The live code, read the way the plugin's page does, to prove it is absent elsewhere.
  const liveCode = () => store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS)?.code ?? "";

  describe("the gate", () => {
    beforeEach(async () => {
      paired = await connect();
    });

    it("covers every registered tool", async () => {
      const { tools: registered } = await paired.listTools();
      expect(registered.map((t) => t.name).sort()).toEqual(Object.keys(CALLS).sort());
    });

    it("fails every tool with the page, never the code, while nothing has ever paired", async () => {
      for (const [name, args] of Object.entries(CALLS)) {
        const result = await paired.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(true);
        expect(text(result), name).toContain("NOT_PAIRED");
        expect(text(result), name).toContain(`"pairing_url": "${pairingUrl()}"`);
        expect(text(result), name).not.toContain("pairing_code");
        expect(text(result), name).not.toContain(liveCode());
      }
    });

    it("gets out of the way once a plugin has paired", async () => {
      store.markPaired();
      const result = await paired.callTool({ name: "get_connection_info", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toContain("connected");
    });
  });

  describe("elicitation", () => {
    it("asks a capable client out of band, then lets the call through once paired", async () => {
      const seen: Record<string, unknown>[] = [];
      paired = await connect({ capabilities: { elicitation: { url: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, (req) => {
        seen.push(req.params);
        // What the human does on that page: pairing lands while the call waits.
        store.markPaired();
        return { action: "accept" };
      });

      const code = store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS)?.code ?? "";
      const result = await paired.callTool({ name: "get_connection_info", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ mode: "url", url: pairingUrl() });
      // The point of URL mode: the secret never transits the client.
      expect(JSON.stringify(seen[0])).not.toContain(code);
    });

    it("keeps a declined prompt declined: the link in the result, no browser tab", async () => {
      paired = await connect({ capabilities: { elicitation: { url: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, () => ({ action: "decline" }));

      const result = await paired.callTool({ name: "poll_results", arguments: {} });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(pairingUrl());
      expect(text(result)).not.toContain(liveCode());
      expect(opened).toEqual([]);
    });

    it("never opens a tab behind a client that owns the prompt, even when it fails", async () => {
      paired = await connect({ capabilities: { elicitation: { url: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, () => {
        throw new Error("the prompt could not be shown");
      });

      const result = await paired.callTool({ name: "poll_results", arguments: {} });
      expect(text(result)).toContain(pairingUrl());
      expect(opened).toEqual([]);
    });

    it("asks once per code, so a retrying agent does not pop a prompt each time", async () => {
      let asks = 0;
      paired = await connect({ capabilities: { elicitation: { url: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, () => {
        asks++;
        return { action: "decline" };
      });

      await paired.callTool({ name: "poll_results", arguments: {} });
      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(asks).toBe(1);
    });

    it("is never sent to a client that does not advertise it", async () => {
      paired = await connect();
      // The SDK refuses the handler outright without the capability, which is why the server
      // has to check first: an unadvertised elicitation is an error, not a no-op.
      expect(() =>
        paired.setRequestHandler(ElicitRequestSchema, () => ({ action: "cancel" })),
      ).toThrow();
      const result = await paired.callTool({ name: "poll_results", arguments: {} });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(pairingUrl());
    });
  });

  describe("opening the page", () => {
    it("opens one tab per process, on the first unpaired call", async () => {
      let clock = 1_000_000;
      store.close();
      store = new RequestStore({ now: () => clock });
      paired = await connect();

      await paired.callTool({ name: "poll_results", arguments: {} });
      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([pairingUrl()]);

      // A later code reaches the human through the link; another tab would only be noise.
      clock += PAIRING_CODE_TTL_MS + 1;
      const later = await paired.callTool({ name: "poll_results", arguments: {} });
      expect(text(later)).toContain(pairingUrl());
      expect(opened).toHaveLength(1);
    });

    it("keeps its one attempt for when the process may open, after a failover", async () => {
      canOpen = false;
      paired = await connect();
      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([]);

      canOpen = true;
      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([pairingUrl()]);
    });

    it("opens it for a client whose elicitation is form-only", async () => {
      paired = await connect({ capabilities: { elicitation: { form: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, () => ({ action: "cancel" }));

      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([pairingUrl()]);
    });

    it("leaves it to an elicitation the client accepted", async () => {
      paired = await connect({ capabilities: { elicitation: { url: {} } } });
      paired.setRequestHandler(ElicitRequestSchema, () => {
        store.markPaired();
        return { action: "accept" };
      });

      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([]);
    });

    it("opens nothing once a plugin has paired", async () => {
      store.markPaired();
      paired = await connect();
      await paired.callTool({ name: "poll_results", arguments: {} });
      expect(opened).toEqual([]);
    });
  });
});

describe("get_schema", () => {
  let store: RequestStore;
  let agent: Client;

  beforeEach(async () => {
    store = new RequestStore();
    store.markPaired();
    const conn = { connectionName: "prod", databaseType: "postgresql", databaseName: "app" };
    store.setConnection({ ...conn, schema: "public" });
    store.setSchema({
      connectionName: "prod",
      scope: connectionScopeKey(conn),
      access: true,
      complete: true,
      tables: [
        { schema: "public", name: "users", columns: [{ name: "id", type: "int4" }] },
        { schema: "public", name: "orders", columns: [{ name: "id", type: "int4" }] },
      ],
    });
    const { server } = createMcpServer(store);
    agent = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), agent.connect(clientSide)]);
  });

  afterEach(async () => {
    await agent.close();
    store.close();
  });

  it("passes the table filter through the tool and names the dialect", async () => {
    const result = await agent.callTool({ name: "get_schema", arguments: { tables: ["users"] } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({
      mode: "detail",
      databaseType: "postgresql",
      matched: 1,
      tables: [{ schema: "public", name: "users" }],
    });
  });

  // The budget is computed on the payload object; this pins it on the text the client receives.
  it("keeps the tool output itself within the budget on a large database", async () => {
    const conn = { connectionName: "prod", databaseType: "postgresql", databaseName: "app" };
    const columns = Array.from({ length: 20 }, (_, i) => ({ name: `column_${i}`, type: "text" }));
    store.setSchema({
      connectionName: "prod",
      scope: connectionScopeKey(conn),
      access: true,
      complete: true,
      tables: Array.from({ length: 400 }, (_, i) => ({
        schema: "public",
        name: `t_${i}`,
        columns,
      })),
    });
    for (const args of [{}, { tables: Array.from({ length: 100 }, (_, i) => `t_${i}`) }]) {
      const out = text(await agent.callTool({ name: "get_schema", arguments: args }));
      expect(JSON.parse(out).returned).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(40_000);
    }
  });

  it("refuses an empty table list rather than answering with nothing", async () => {
    const result = await agent.callTool({ name: "get_schema", arguments: { tables: [] } });
    expect(result.isError).toBe(true);
  });
});
