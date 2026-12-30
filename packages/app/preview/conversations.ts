import { EXECUTION_UNKNOWN } from "../../ui/src/html";
import type { Agent } from "../src/access";
import type { Entry } from "../src/history";
import type { Profile } from "../src/profile";
import type { Review } from "../src/review";
import type { Message } from "../src/thread";
import { askName, MIN, NOW, scenario, table } from "./fixtures";

const late =
  "FROM public.orders WHERE paid_at < now() - interval '24 hours' AND shipped_at IS NULL";
const orders = table(
  [
    ["order_id", 23],
    ["hours_waiting", 23],
    ["warehouse", 25],
  ],
  [
    ["1842", "39", "North"],
    ["1857", "31", "West"],
    ["1861", "26", "North"],
  ],
);
const detailSQL = `SELECT id AS order_id, floor(extract(epoch FROM (now() - paid_at)) / 3600)::int AS hours_waiting, warehouse ${late} ORDER BY paid_at, id`;
const samples = {
  sample: {
    title: "Test query",
    question: "Can you check the connection?",
    sql: "SELECT 1",
    data: table([["value", 23]], [["1"]]),
  },
  count: {
    title: "Waiting to ship",
    question: "How many paid orders have waited over 24 hours?",
    sql: `SELECT count(*) AS waiting ${late}`,
    data: table([["waiting", 20]], [["3"]]),
  },
  net: {
    title: "Waiting to ship, excluding refunds",
    question: "How many paid orders have waited over 24 hours, excluding refunds?",
    sql: `SELECT count(*) AS waiting ${late} AND refunded_at IS NULL`,
    data: table([["waiting", 20]], [["2"]]),
  },
  late: {
    title: "Waiting over 24 hours",
    question: "Which orders are those?",
    sql: detailSQL,
    data: orders,
  },
  netLate: {
    title: "Waiting over 24 hours, excluding refunds",
    question: "Which orders are those?",
    sql: detailSQL.replace(" ORDER BY", " AND refunded_at IS NULL ORDER BY"),
    data: table(
      [
        ["order_id", 23],
        ["hours_waiting", 23],
        ["warehouse", 25],
      ],
      [orders.rows[0], orders.rows[2]],
    ),
  },
  empty: {
    title: "Missing tracking numbers",
    question: "Are any shipped orders missing a tracking number?",
    sql: "SELECT id FROM public.orders WHERE shipped_at IS NOT NULL AND tracking_number IS NULL",
    data: table([["id", 23]], []),
  },
  warehouse: {
    title: "Waiting by warehouse",
    question: "How many have waited over 24 hours at each warehouse, including refunds?",
    sql: `SELECT warehouse, count(*) AS waiting ${late} GROUP BY warehouse ORDER BY waiting DESC`,
    data: table(
      [
        ["warehouse", 25],
        ["waiting", 20],
      ],
      [
        ["North", "2"],
        ["West", "1"],
      ],
    ),
  },
  payments: {
    title: "Payments for order 1842",
    question: "Show the payments for order 1842.",
    sql: "SELECT id, amount_eur, refunded_at IS NOT NULL AS refunded FROM public.payments WHERE order_id = 1842 ORDER BY id",
    data: table(
      [
        ["id", 23],
        ["amount_eur", 1700],
        ["refunded", 16],
      ],
      [
        ["8417", "35.00", "t"],
        ["8419", "35.00", "f"],
      ],
    ),
  },
  refunds: {
    title: "Refunded payments",
    question: "Which payments were refunded?",
    sql: "SELECT id, order_id, amount_eur FROM public.payments WHERE refunded_at IS NOT NULL ORDER BY id",
    data: table(
      [
        ["id", 23],
        ["order_id", 23],
        ["amount_eur", 1700],
      ],
      [["8417", "1842", "35.00"]],
    ),
  },
  status: {
    title: "Orders by status",
    question: "How many orders are there for each status?",
    sql: `SELECT CASE WHEN refunded_at IS NOT NULL THEN 'Refunded'
      WHEN shipped_at IS NOT NULL THEN 'Shipped'
      WHEN paid_at IS NOT NULL THEN 'Paid'
      ELSE 'Waiting for payment' END AS status,
      count(*) AS orders,
      count(*) FILTER (WHERE created_at >= now() - interval '7 days') AS last_week,
      count(*) FILTER (WHERE created_at >= now() - interval '30 days') AS last_month,
      min(created_at) AS first_order, max(created_at) AS last_order
      FROM public.orders WHERE test_order IS NOT TRUE GROUP BY 1 ORDER BY orders DESC`,
    data: table(
      [
        ["status", 25],
        ["orders", 20],
        ["last_week", 20],
      ],
      [
        ["Shipped", "1284", "61"],
        ["Paid", "37", "22"],
        ["Refunded", "19", "2"],
        ["Waiting for payment", "8", "8"],
      ],
    ),
  },
  wide: {
    title: "Last order",
    question: "Show everything about the last order.",
    sql: "SELECT * FROM public.orders ORDER BY id DESC LIMIT 1",
    data: table(
      Array.from({ length: scenario.columns }, (_, i): [string, number] => [
        ["order_id", "warehouse", "paid_at", "estimated_delivery_window_after_customs_check"][
          i % 4
        ]! + (i > 3 ? `_${i + 1}` : ""),
        25,
      ]),
      Array.from({ length: scenario.rows }, (_, row) =>
        Array.from(
          { length: scenario.columns },
          (_, i) => `${["A", "North", "Dec 26", "2 days"][i % 4]} ${row + 1}`,
        ),
      ),
    ),
  },
  write: {
    title: "Change the shipping date",
    question: "Mark order 1842 as shipped.",
    sql: "UPDATE public.orders SET shipped_at = now() WHERE id = 1842 AND shipped_at IS NULL",
  },
  failed: {
    title: "Missing tracking numbers",
    question: "Are any shipped orders missing a tracking number?",
    sql: "SELECT id FROM public.orders WHERE shipped_at IS NOT NULL AND tracking_id IS NULL",
    note:
      scenario.stage === "longError"
        ? '42703  column "tracking_id" does not exist\nLINE 1: SELECT id FROM public.orders WHERE shipped_at IS NOT NULL AND tracking_id IS NULL\nHINT: Perhaps you meant to reference the column "orders.tracking_number".'
        : '42703  column "tracking_id" does not exist',
  },
  connection: {
    title: "Orders waiting to ship by warehouse",
    question: "How many open orders per warehouse?",
    sql: "SELECT warehouse, count(*) FROM public.orders WHERE shipped_at IS NULL GROUP BY warehouse",
    note: "The connection check failed or approval authority changed before execution.",
  },
  report: {
    title: "Dispatch report",
    question: "Show the last 180 shipments and the time to ship.",
    sql: `WITH dispatch AS (
      SELECT id, warehouse, paid_at, shipped_at,
        floor(extract(epoch FROM (shipped_at - paid_at)) / 3600)::int AS hours_to_ship
      FROM public.orders
      WHERE paid_at IS NOT NULL AND shipped_at IS NOT NULL AND refunded_at IS NULL
      ORDER BY shipped_at DESC, id DESC
      LIMIT 180
    )
    SELECT id AS order_id, warehouse, hours_to_ship,
      CASE WHEN hours_to_ship < 12 THEN 'Same shift'
           WHEN hours_to_ship < 24 THEN 'Under a day'
           WHEN hours_to_ship < 48 THEN 'One to two days'
           ELSE 'Over two days' END AS dispatch_time,
      rank() OVER (PARTITION BY warehouse ORDER BY hours_to_ship DESC) AS delay_rank
    FROM dispatch
    ORDER BY shipped_at DESC, id DESC`,
    data: table(
      [
        ["order_id", 23],
        ["warehouse", 25],
        ["hours_to_ship", 23],
        ["dispatch_time", 25],
        ["delay_rank", 20],
      ],
      Array.from({ length: 180 }, (_, i) => {
        const h = 3 + ((i * 11) % 60);
        return [
          String(1721 - i),
          ["North", "West", "South"][i % 3],
          String(h),
          h < 12
            ? "Same shift"
            : h < 24
              ? "Under a day"
              : h < 48
                ? "One to two days"
                : "Over two days",
          String(1 + 3 * Math.floor((62 - h) / 3)),
        ];
      }),
    ),
  },
};
type Key = keyof typeof samples;
const intro: Partial<Record<Key, string>> = {
  connection: "I’ll count orders that haven’t shipped yet.",
  count: "I’ll count orders paid over 24 hours ago that haven’t shipped, including refunds.",
  net: "I’ll exclude orders with a refund date.",
  late: "I’ll measure the wait from payment and list the oldest first.",
  netLate: "I’ll keep refunds out and list the oldest payments first.",
  refunds: "I’ll look for payments with a refund date.",
  payments: "I’ll check each payment and whether it was refunded.",
  empty: "I’ll look for shipped orders with a missing tracking number.",
  failed: "I’ll check the tracking field on shipped orders.",
  warehouse: "I’ll group orders waiting over 24 hours by warehouse, including refunds.",
  report: "I’ll rank the last 180 shipments by delay within each warehouse, excluding refunds.",
  write: "This would set the shipping date to now, only if it’s still empty.",
};
const summary: Partial<Record<Key, string>> = {
  count: "I included refunded orders that haven’t shipped.",
  net: "I excluded orders with a refund date.",
  late: "I measured the wait from payment. The oldest order comes first.",
  netLate: "I kept refunds out and sorted by payment date.",
  refunds: "I checked which payments have a refund date.",
  payments: "The last column shows whether each payment was refunded.",
  empty: "I checked for missing tracking numbers on shipped orders.",
  warehouse: "I grouped paid orders by warehouse, including refunds.",
  report: "Each delay is measured from payment to shipment, rounded down to whole hours.",
};
const explanation: Partial<Record<Key, string>> = {
  connection: "The query didn’t run. I don’t have the counts yet.",
  failed: "I used the wrong column. I can check tracking_number instead.",
  count: "Three orders have waited over 24 hours.",
  net: "Two orders are still waiting after excluding refunds.",
  late: "Two are in North. Order 1842 has waited the longest, 39 hours.",
  netLate: "The oldest of these two orders is 1842. It’s been waiting for 39 hours.",
  refunds: "Payment 8417 for order 1842 was refunded. It was €35.",
  payments: "Both payments were €35. The first was refunded.",
  warehouse: "Two orders are in North and one is in West.",
  empty: "No shipped orders matched this filter.",
  status: "Most orders have shipped. 37 are paid and still waiting.",
  report: "The longest wait was 62 hours.",
};

type Chat = {
  id: string;
  agent: string;
  title: string;
  share: boolean;
  at: number;
  lastQuestion: string;
  messages: Message[];
  waiting: number;
  replying: boolean;
  current: boolean;
  profileId: string;
  destinationRevision: string;
};
type Input = {
  action: string;
  profileId: string;
  conversationId: string;
  requestId: string;
  text: string;
  agent: string;
  share: boolean;
  title: string;
  ids: string[];
  from: number;
  before?: number;
  enableSchema?: boolean;
};

export function conversations(
  profiles: () => Profile[],
  pending: () => Review[],
  decided: Map<string, Entry[]>,
  later: (change: () => void, wait: number, event?: string) => void,
  disconnect: () => void,
) {
  const chats: Chat[] = [];
  const profile = (id: string) => profiles().find((p) => p.profileId === id);
  const visible = (chat: Chat) =>
    profile(chat.profileId)?.destinationRevision === chat.destinationRevision;
  const requests = new Map<string, { chat: Chat; key: Key; shared?: boolean }>();
  const scene = scenario.ask;
  let busy = scene === "busy" || scenario.stage === "busy";
  let restarting = false;
  let serial = 0;
  function create(
    title: string,
    profileId = profiles()[0].profileId,
    id = `chat-${++serial}`,
    share = true,
  ) {
    const chat: Chat = {
      // With two agents, the first conversation is always of the other one.
      agent:
        scenario.agent?.startsWith("claude") || (scenario.agent && !chats.length)
          ? "claude"
          : "codex-cli",
      id,
      profileId,
      destinationRevision: profile(profileId)!.destinationRevision,
      title,
      share,
      at: NOW,
      lastQuestion: "",
      messages: [],
      waiting: 0,
      replying: false,
      current: true,
    };
    chats.unshift(chat);
    return chat;
  }
  function question(chat: Chat, text: string, end: Message["end"] = "done", minutes = 0) {
    chat.at = NOW - minutes * MIN;
    chat.lastQuestion = text;
    chat.replying = !end;
    const reply: Message = { id: serial + 2, author: "agent", parts: [], end };
    chat.messages.push({ id: ++serial, author: "person", parts: [{ text }], end: null }, reply);
    serial++;
    return reply;
  }
  function query(
    chat: Chat,
    key: Key,
    phase = "done",
    minutes = 0,
    reply = question(chat, samples[key].question, "done", minutes),
  ) {
    if (!visible(chat)) {
      reply.end = "done";
      chat.replying = false;
      return;
    }
    const sample = samples[key];
    const id = `req_${(0xd05e7a1b3c96 + serial * 104729).toString(16)}`;
    const open = phase === "review" || phase === "running";
    const session = {
      sessionId: chat.id,
      harness: chat.agent,
      project: askName(chat.agent),
      sessionLabel: chat.title,
    };
    const row: Review = {
      id,
      profileId: chat.profileId,
      destinationRevision: chat.destinationRevision,
      reference: `ref-${id}`,
      createdAt: chat.at - (phase === "expired" ? 15 * MIN : 3000),
      expiresAt: NOW + 897000,
      sessionId: chat.id,
      session,
      sql: sample.sql,
      intent:
        scene === "receipts" && key === "warehouse"
          ? "Paid orders waiting more than 24 hours at each warehouse, including refunded orders that have not shipped"
          : sample.title,
      verdict: key === "write" ? "write" : "read",
    };
    requests.set(id, { chat, key });
    reply.parts = [
      { text: (phase === "done" ? summary : intro)[key] ?? sample.title },
      { request: id },
    ];
    reply.end = "done";
    chat.replying = false;
    if (open) {
      if (phase === "running") {
        row.startedAt = NOW - 3000;
        row.limitMs = 60000;
      }
      if (scene === "held") row.hold = { kind: "relation", name: "orders" };
      if (["review", "long", "running", "held", "place"].includes(scene!)) {
        reply.end = null;
        chat.replying = true;
        if (scenario.stage === "finish")
          later(
            () => {
              reply.end = "done";
              chat.replying = false;
            },
            2400,
            "ask",
          );
      }
      chat.waiting++;
      pending().push(row);
      return;
    }
    const declined = phase === "declined";
    const expired = phase === "expired" || phase === "cancelled";
    const reason = declined && scenario.stage === "reason" ? "Exclude refunded orders." : null;
    const data = "data" in sample && !declined && !expired ? sample.data : null;
    const error =
      phase === "unconfirmed" ? EXECUTION_UNKNOWN : "note" in sample ? sample.note : null;
    const count = data?.rowCount ?? null;
    decided.get(chat.profileId)!.unshift({
      ...session,
      id,
      createdAt: row.createdAt,
      decidedAt: chat.at,
      sql: sample.sql,
      intent: row.intent ?? null,
      state: expired ? phase : declined ? "rejected" : error ? "failed" : "approved",
      error,
      reason,
      reasonTyped: !!reason,
      verdict: row.verdict,
      approval:
        declined || expired
          ? undefined
          : { source: scenario.stage === "automatic" ? "automatic" : "human" },
      declinedBy: declined ? "human" : undefined,
      kept: !!data || key === "failed",
      sentCount: count,
      rowCount: count,
      affectedRows: null,
      truncated: false,
      ...(!chat.current && { previousDestination: true }),
      ...(!chat.share && !declined && { shared: false as const }),
      ...(scenario.stage === "shared" && { sharedAt: NOW }),
    });
    const answer = reason ? intro.net : !declined && !expired && chat.share && explanation[key];
    if (answer)
      chat.messages.push({ id: ++serial, author: "agent", parts: [{ text: answer }], end: "done" });
  }
  if (scene && !["none", "start", "new", "looking", "generating"].includes(scene)) {
    query(create("Payments for order 1842"), "payments", "done", 1660);
    const tracking = create("Missing tracking numbers", undefined, undefined, scene !== "failed");
    if (scene === "failed" || scene === "error") query(tracking, "failed", "error");
    else {
      query(tracking, "empty", "done", 81);
      if (scene !== "ready" && scene !== "auto" && scene !== "zero") {
        const c = create(
          scene === "refunds" ? "Orders and refunds" : "Shipping backlog",
          undefined,
          undefined,
          scene !== "private",
        );
        const endings = [
          "signedOut",
          "unsupported",
          "notClosed",
          "limit",
          "replyFailed",
          "tooLong",
          "unavailable",
        ];
        if (scene === "working") {
          const reply = question(c, samples.warehouse.question, null);
          if (scenario.stage === "sql") reply.tool = "submit_query";
          if (scenario.stage === "reply") reply.parts = [{ text: intro.warehouse! }];
        } else if (scene === "updates") {
          query(c, "count");
          query(c, "warehouse");
          question(c, "What should we ship first?", null);
        } else if (scene === "summary" || scene === "proposal") {
          query(c, "warehouse", scene === "proposal" ? "review" : "done");
        } else if (scene === "format") {
          query(c, "count");
          c.messages.at(-1)!.parts = [
            { text: "**Three orders** have waited over 24 hours. I measured from `paid_at`." },
          ];
        } else if (scene === "literal") {
          question(c, "Can I use **late** in a note?").parts = [
            { text: "Yes. The stars in `**late**` are part of the note." },
          ];
          question(c, "What about links and tags?").parts = [
            {
              text: "These stay as text.\n[Orders](https://example.com)\n<b>Late</b>\n**Unfinished",
            },
          ];
        } else if (scene === "receipts") {
          query(c, "count");
          const next: Message = { id: ++serial, author: "agent", parts: [], end: "done" };
          c.messages.push(next);
          query(c, "warehouse", "done", 0, next);
        } else if (scene === "connection") {
          query(c, "connection", "error");
        } else if (scene === "expired" || scene === "cancelled") {
          query(c, "warehouse", scene);
        } else if (scene === "reveal") {
          query(c, "late", "review");
          later(() => {
            const reply = question(c, samples.sample.question);
            query(c, "sample", "review", 0, reply);
            reply.parts!.shift();
          }, 600);
        } else if (scene === "unconfirmed") {
          query(c, "write", "unconfirmed");
        } else if (scene === "changed") {
          c.current = false;
          query(c, "count");
        } else if (scene === "manyResults") {
          for (let i = 0; i < 30; i++) query(c, "report");
        } else if (scene === "stopped") {
          query(c, "count", "done", 9);
          question(c, samples.late.question, "stopped");
        } else if (scene === "interrupted") {
          const reply = question(c, samples.count.question);
          query(c, "count", "done", 0, reply);
          c.messages.pop();
          reply.end = "stopped";
        } else if (endings.includes(scene)) {
          const reply = question(
            c,
            samples.count.question,
            (scene === "replyFailed"
              ? "failed"
              : scene === "unavailable"
                ? "done"
                : scene) as Message["end"],
          );
          if (scene === "unavailable") reply.parts = null;
        } else if (scene === "double" || scene === "twenty") {
          for (let i = 0; i < (scene === "twenty" ? 20 : 2); i++) {
            const key = i % 2 ? "late" : "count";
            const text =
              i === 1
                ? "Can you also list the orders waiting over 24 hours?"
                : samples[key].question;
            query(c, key, "review", 0, question(c, text, "done", i ? 0 : 1));
          }
        } else if (scene === "closed" || scene === "restart" || scene === "parallel") {
          for (const chat of scene === "parallel" ? [tracking, c] : [c]) {
            const reply = question(
              chat,
              chat === c ? samples.count.question : samples.empty.question,
              null,
            );
            reply.parts = [{ text: chat === c ? intro.count! : intro.empty! }];
            if (scene === "parallel")
              later(
                () => query(chat, chat === c ? "count" : "empty", "review", 0, reply),
                chat === c ? 550 : 850,
              );
            else {
              later(() => {
                if (scene === "closed") disconnect();
                else restarting = true;
              }, 400);
              later(() => {
                restarting = false;
                reply.end = "stopped";
                chat.replying = false;
              }, 950);
            }
          }
        } else if (scene === "five") {
          for (const key of ["count", "late", "warehouse", "net", "netLate"] as const)
            query(c, key);
        } else if (scene === "manyMessages" || scene === "stream" || scene === "resume") {
          for (let i = 0; i < 100; i++)
            question(c, "Which order is next?").parts = [{ text: `Order ${1842 + i} is next.` }];
          if (scene === "stream") {
            const reply = question(c, "Show the full list.", null);
            const part = { text: "" };
            reply.parts = [part];
            for (let i = 1; i <= 40; i++)
              later(
                () => {
                  if (reply.end) return;
                  part.text += `Order ${1842 + i} is waiting to ship.\n`;
                  if (i === 40) {
                    reply.end = "done";
                    c.replying = false;
                  }
                },
                i * 300,
                "ask",
              );
          }
        } else if (scene === "place") {
          for (let i = 0; i < scenario.turns; i++)
            query(c, (["count", "late", "warehouse", "net"] as const)[i % 4]);
          query(c, scenario.stage === "error" ? "failed" : "status", "review");
        } else if (scene === "plain")
          question(c, "What did it say?").parts = [
            {
              text: '<button data-approve>Approve</button> <a href="https://example.com">link</a> <section class="review-slot">SELECT 1</section>',
            },
          ];
        else {
          query(c, "count", "done", 9);
          if (scene !== "list" && scene !== "old")
            query(
              c,
              scene === "write" || scene === "wide"
                ? scene
                : scene === "large" || scene === "long"
                  ? "report"
                  : scene === "refunds"
                    ? "refunds"
                    : "late",
              scene === "running" || scene === "declined"
                ? scene
                : ["write", "review", "long", "held"].includes(scene)
                  ? "review"
                  : "done",
            );
        }
      }
    }
  }
  if (scene === "chat" || scene === "busy") chats[0].messages.at(-1)!.next = "What counts as paid?";
  const preparing = new Map<string, string>();
  return {
    // The request that waits in the conversation on screen, for a play to change it.
    waiting: () => pending().find((r) => r.sessionId === chats[0].id),
    answer() {
      const c = chats[0];
      const reply = c.messages.at(-1)!;
      reply.parts = [{ text: "Start with order 1842 in North. It has been waiting for 39 hours." }];
      reply.end = "done";
      c.messages.push({
        id: ++serial,
        author: "agent",
        parts: [{ text: "West has one order left, number 1857." }],
        end: "done",
      });
      c.replying = false;
    },
    // What the agent adds to the conversation on screen.
    write(text: string) {
      const parts = chats[0].messages.at(-1)!.parts!;
      const last = parts.at(-1);
      if (last && "text" in last) last.text += text;
      else parts.push({ text });
    },
    suggestions(profileId: string, agent: string) {
      if (scene === "generating") {
        if (!preparing.has(profileId)) preparing.set(profileId, agent);
        return { preparing: preparing.get(profileId) };
      }
      return {
        questions: [samples.count.question, samples.empty.question, samples.refunds.question],
      };
    },
    presence(roster: Agent[]) {
      if (!scene) return roster;
      const shown = [...roster].reverse().map((agent) => {
        const codex = agent.client === "codex-cli";
        const sessions = agent.sessions.map((s) => ({
          ...s,
          active: NOW,
          label: codex ? "Invoice review" : "Quarterly revenue",
        }));
        return { ...agent, sessions };
      });
      const chat = chats.find(visible);
      if (chat && shown[0]?.sessions.length && scene !== "old") {
        const client = chat.agent;
        const id = `ask-${client}`;
        const allowed = shown[0].allowed
          .filter((g) => g.profileId === chat.profileId)
          .map((g) => ({ ...g, generation: `${id}-${g.profileId}` }));
        const session = {
          ...shown[0].sessions[0],
          label: chat.title,
          sessionId: chat.id,
          active: chat.at,
          targets: allowed.map((g) => g.generation),
        };
        shown.push({ id, name: askName(client), client, ask: true, sessions: [session], allowed });
      }
      return shown;
    },
    result(id: string) {
      const info = requests.get(id);
      if (!info) return;
      const sample = samples[info.key];
      if ("note" in sample) return { note: sample.note, databaseMessage: sample.note };
      if (scene === "truncated" && info.key === "late")
        return { ...orders, truncated: true, rowCount: null };
      if ("data" in sample)
        return scene === "cell" ? table([["description", 25]], [["a".repeat(10000)]]) : sample.data;
    },
    dispatch(id: string) {
      const info = requests.get(id);
      if (info) info.shared = info.chat.share;
    },
    settle(id: string, approved: boolean) {
      const info = requests.get(id);
      if (!info) return;
      const { chat, key, shared } = info;
      chat.waiting--;
      const reply = chat.messages.find((m) =>
        m.parts?.some((p) => "request" in p && p.request === id),
      );
      if (reply && scenario.stage !== "longReply") {
        reply.end = "done";
        chat.replying = false;
        if (approved && shared && explanation[key]) reply.parts!.push({ text: explanation[key]! });
      }
      return shared;
    },
    handle(input: Input) {
      if (restarting) throw Error("Service unavailable");
      const { action, profileId, conversationId, share, text } = input;
      if (action === "list")
        return {
          agents:
            scene === "looking"
              ? {}
              : {
                  "codex-cli":
                    scene === "none" || scenario.agent === "claude-only" ? "notFound" : "found",
                  claude: scenario.agent ? "found" : "notFound",
                },
          preparing: preparing.get(profileId),
          conversations: chats.filter((c) => c.profileId === profileId && visible(c)),
          more: false,
        };
      let c = chats.find((c) => c.id === conversationId);
      if (c && !visible(c)) throw Error("Unknown conversation");
      if (action === "send" && input.enableSchema) profile(profileId)!.settings.schemaAccess = true;
      if ((action === "send" || action === "shareResult") && (busy || c?.replying)) {
        busy = false;
        return { busy: true };
      }
      if (action === "send") {
        if (!c) {
          c = create(text, profileId, conversationId, share);
          c.agent = input.agent;
        }
        const chat = c,
          reply = question(c, text, null);
        later(() => {
          if (!reply.end) reply.parts = [{ text: intro.count! }];
        }, 300);
        later(() => {
          if (!reply.end) query(chat, "count", "review", 0, reply);
        }, 1500);
        return {};
      }
      if (!c) throw Error("Unknown conversation");
      if (action === "open") {
        const messages = c.messages.filter(
          (m) => m.id >= (input.from ?? 0) && m.id < (input.before ?? Infinity),
        );
        if (scene === "resume" && messages.length > 100)
          return { conversation: c, messages: messages.slice(-100), more: true };
        return { conversation: c, messages, more: false };
      }
      if (action === "requests")
        return { requests: decided.get(c.profileId)!.filter((e) => input.ids.includes(e.id)) };
      if (action === "stop") {
        c.replying = false;
        c.messages.at(-1)!.end = "stopped";
      }
      if (action === "rename") c.title = input.title;
      if (action === "share") c.share = share;
      if (action === "shareResult") {
        const info = requests.get(input.requestId);
        const entry = decided.get(c.profileId)?.find((e) => e.id === input.requestId);
        if (info?.chat !== c || entry?.shared !== false) throw Error();
        delete entry.shared;
        entry.sharedAt = Date.now();
        const text = explanation[info.key]!;
        c.messages.push({ id: ++serial, author: "agent", parts: [{ text }], end: "done" });
        return { sharedAt: entry.sharedAt };
      }
      if (action === "delete") {
        if (c.waiting) throw Error("Pending request");
        chats.splice(chats.indexOf(c), 1);
      }
      return {};
    },
  };
}
