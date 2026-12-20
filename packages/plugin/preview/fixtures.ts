import type { ActivityEntry, Proposal, SessionMeta, SessionRoster } from "@gatekeeper/shared";
import { capResult, type HistResult } from "../../ui/src/result";
import type { HistItem } from "../../ui/src/types";
import type { ConnectionInfo } from "../src/host/contract";

// Synthetic data for the preview only: invented projects, tables and addresses on
// example.com, so nothing here can be mistaken for a real database or a real person.

const params = new URLSearchParams(location.search);
const num = (key: string, fallback: number) => {
  const raw = params.get(key);
  return raw === null || Number.isNaN(Number(raw)) ? fallback : Number(raw);
};

export const scenario = {
  agents: num("agents", 2),
  queue: num("queue", 3),
  history: num("history", 12),
  // Activity entries per page; a large one shows past months without scrolling to load them.
  page: num("page", 40),
  // A broker without activity paging or the evaluator check route.
  legacy: num("legacy", 0),
  // How long an approved query runs, to see the running row, Stop and the auto-stop.
  delay: num("delay", 400),
  // 0 empties the Audit Trail, to see its empty state; history=0 alone keeps the older days.
  audit: num("audit", 1),
  // 0 opens on the pairing screen, which takes PAIRING_CODE.
  paired: num("paired", 1),
  survey: num("survey", 0),
  // Seconds no server answers after load; with paired=0, the no-server screen and its hint.
  down: num("down", 0),
  // A synthetic TypeSafe key lets Auto mode turn on unless the broker lacks the check route.
  evaluator: num("evaluator", 0),
  // A real broker on this loopback port instead of the in-memory one, with this token and this
  // host name: each preview page is then a host of its own.
  broker: num("broker", 0),
  token: params.get("token"),
  name: params.get("name") ?? undefined,
  // destructive or both changes the default write. upsert puts an insert first.
  need: params.get("need"),
  // The rows a host keeps before it stops reading, as a host on the reference executor does at
  // its cap: a longer result comes back cut, with no total. -1 runs every result whole.
  cut: num("cut", -1),
};

export const PAIRING_CODE = "482913";

export const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;

// Any engine but PostgreSQL and MySQL (sqlite, sqlserver...) opens the "not officially tested"
// notice.
const engine = (params.get("engine") ?? "postgresql") as ConnectionInfo["databaseType"];

export const CONNECTION = {
  connectionType: engine,
  id: 7,
  workspaceId: 0,
  connectionName: "gatekeeper_test",
  databaseType: engine,
  databaseName: "gatekeeper_test",
  defaultSchema: "public",
  readOnlyMode: false,
};

const HARNESSES = ["claude-code", "codex", "opencode"];
const PROJECTS = [
  "billing-api",
  "analytics",
  "web-app",
  "etl-jobs",
  "search-indexer",
  "payments",
  "notifications",
  "admin-panel",
  "mobile-api",
  "reporting",
  "crm-sync",
  "auth-service",
  "catalog",
  "inventory",
  "pricing",
  "ml-features",
  "docs-site",
  "data-quality",
  "infra-scripts",
  "support-tools",
];
const TASKS = [
  "Investigate duplicate invoices",
  "Weekly retention report",
  "Fix the slow product search",
  "Backfill the October exports",
  "Audit unused indexes",
  "Reconcile refunds with the payment provider",
  "Clean up stale sessions",
  "Draft the churn dashboard",
];

export function session(i: number): SessionMeta {
  return {
    sessionId: `sess_${(0x8f2c1d07 + i * 7919).toString(16)}`,
    harness: HARNESSES[i % HARNESSES.length],
    harnessVersion: null,
    project: PROJECTS[i % PROJECTS.length],
    sessionLabel: TASKS[i % TASKS.length],
  };
}

export function roster(): SessionRoster[] {
  return Array.from({ length: scenario.agents }, (_, i) => {
    const s = session(i);
    const active = i % 3 === 0;
    return {
      ...s,
      createdAt: Date.now() - 3 * 60 * MIN,
      lastSeen: Date.now() - 5_000,
      lastActive: active ? Date.now() - 10_000 : NOW - (4 + i * 3) * MIN,
      connection: CONNECTION.connectionName,
      leftAt: null,
      pendingCount: 0,
      lastIntent: null,
    };
  });
}

export const SQL = {
  plans: `SELECT p.name AS plan, SUM(i.amount_eur) AS revenue_eur
FROM invoices i
JOIN subscriptions s ON s.id = i.subscription_id
JOIN plans p ON p.id = s.plan_id
WHERE i.issued_at >= '2026-07-01' AND i.issued_at < '2026-10-01'
GROUP BY p.name
ORDER BY revenue_eur DESC`,
  unpaid: `SELECT i.invoice_number, i.amount_eur, i.issued_at
FROM invoices i
LEFT JOIN payments p ON p.invoice_id = i.id
WHERE p.id IS NULL
ORDER BY i.issued_at DESC
LIMIT 100`,
  voidDup: `UPDATE invoices SET status = 'void' WHERE invoice_number IN ('INV-2610-1040', 'INV-2610-1047')`,
  dup: `SELECT invoice_number, customer_id, customer_email, amount_eur, issued_at, copies
FROM (
  SELECT i.invoice_number, i.customer_id, c.email AS customer_email, i.amount_eur, i.issued_at,
    COUNT(*) OVER (PARTITION BY i.invoice_number) AS copies
  FROM invoices i
  JOIN customers c ON c.id = i.customer_id
  WHERE i.issued_at >= '2026-10-01'
) d
WHERE copies > 1
ORDER BY invoice_number, issued_at`,
  active: `SELECT date_trunc('week', o.created_at) AS week, COUNT(DISTINCT o.customer_id) AS active_customers
FROM orders o
WHERE o.created_at >= '2026-08-01'
GROUP BY week
ORDER BY week`,
  join: `SELECT i.invoice_number, p.amount_eur, p.paid_at
FROM invoices i
JOIN payments p ON p.order_ref = i.order_id`,
  cohort: `SELECT date_trunc('month', created_at) AS cohort, COUNT(*) AS customers
FROM customers
WHERE created_at >= '2026-08-01'
GROUP BY cohort`,
  status: `SELECT status, COUNT(*) AS invoices FROM invoices GROUP BY status`,
  notes: `SELECT c.email, n.body FROM customers c JOIN support_notes n ON n.customer_id = c.id ORDER BY n.created_at DESC LIMIT 50`,
  orders: `SELECT o.id AS order_id, o.order_number, o.customer_id, c.name AS customer_name,
  c.email AS customer_email, c.phone AS customer_phone, o.billing_country, o.billing_city,
  o.shipping_method, s.tracking_number, o.status, o.currency, o.subtotal_eur, o.tax_eur,
  o.shipping_eur, o.discount_eur, o.total_eur, o.items, o.is_gift, o.coupon_code,
  o.created_at, o.paid_at, s.shipped_at, o.metadata
FROM orders o
JOIN customers c ON c.id = o.customer_id
LEFT JOIN shipments s ON s.order_id = o.id
WHERE o.created_at >= '2026-10-01'
ORDER BY o.id
LIMIT 2000`,
  // Person and client data returned, plus a filter on a phone it never returns: not flagged.
  contacts: `SELECT c.email, a.company_name, a.contract_value, a.headcount
FROM customers c
JOIN accounts a ON a.id = c.account_id
WHERE c.phone LIKE '+33%'`,
  // A function's columns that no analysis can list.
  points: `SELECT c.email, f.*
FROM customers c
CROSS JOIN LATERAL contact_points(c.id) f`,
  // A dollar-quoted value spanning lines, whose spaces and line breaks the layout must keep.
  reminder: `SELECT c.email, $$Dear customer,
   your invoice   INV-2610-1040 is overdue.$$ AS reminder FROM customers c WHERE c.id = 42`,
  unread: `SELECT DATE_FORMAT(i.issued_at, '%Y-%m') AS month, SUM(j.amount_eur) AS paid_eur
FROM \`invoices\` i
JOIN JSON_TABLE(i.payments, '$[*]' COLUMNS (amount_eur DECIMAL(10, 2) PATH '$.amount')) j
WHERE i.status = 'invoice:paid'
GROUP BY month`,
  hidden: "DELETE FROM invoices x\u00a0WHERE\u00a0false",
  // Each quotes an apostrophe in a construct only its engine reads as one token: a rough cut
  // would open a value there and draw the live SQL after it as text.
  dollarRead:
    "SELECT $$it's$$ AS note, (SELECT email FROM customers WHERE id = 42) AS contact, 'y' AS flag",
  dollarWrite:
    "UPDATE customers SET name = $$it's$$ WHERE id = 42 AND name <> 'x' RETURNING email, phone",
  hashWrite: "UPDATE customers SET name = 'Ana' # it's fixed\n, phone = NULL WHERE id = 42",
  bracketWrite: "UPDATE customers SET [it's] = 1, phone = NULL WHERE id = 42",
  // Two right-to-left values side by side, which the browser would draw swapped.
  rtl: "INSERT INTO payments (payer, payee, amount_eur) VALUES ('אלף', 'בית', 100)",
  // A lone CR inside a -- comment: MySQL and SQLite read the comment on to the LF.
  crComment: "UPDATE customers SET name = 'Ana' -- set by hand\r, phone = NULL WHERE id = 42",
  crPlain: "UPDATE customers SET name = 'O\\'Brien' -- set by hand\r, phone = NULL WHERE id = 42",
  // Blank lines inside a comment are part of it and kept, so they push the WHERE below a capped
  // box.
  padded: `UPDATE invoices SET status = 'void'
/* duplicates found by the nightly check${"\n".repeat(40)}*/
WHERE invoice_number IN ('INV-2610-1040', 'INV-2610-1047')`,
};

// eol=crlf or eol=cr sends every statement with that line ending, as an agent on Windows may.
const EOL = params.get("eol") === "crlf" ? "\r\n" : params.get("eol") === "cr" ? "\r" : "";
if (EOL) {
  for (const key of Object.keys(SQL) as (keyof typeof SQL)[]) {
    SQL[key] = SQL[key].replace(/\n/g, EOL);
  }
}

export const COLUMNS: Record<string, { name: string; type: string }[]> = {
  invoices: [
    { name: "id", type: "integer" },
    { name: "invoice_number", type: "text" },
    { name: "customer_id", type: "integer" },
    { name: "subscription_id", type: "integer" },
    { name: "order_id", type: "integer" },
    { name: "amount_eur", type: "numeric" },
    { name: "status", type: "text" },
    { name: "issued_at", type: "timestamptz" },
  ],
  customers: [
    { name: "id", type: "integer" },
    { name: "email", type: "text" },
    { name: "phone", type: "text" },
    { name: "name", type: "text" },
    { name: "account_id", type: "integer" },
    { name: "created_at", type: "timestamptz" },
  ],
  payments: [
    { name: "id", type: "integer" },
    { name: "invoice_id", type: "integer" },
    { name: "amount_eur", type: "numeric" },
    { name: "paid_at", type: "timestamptz" },
  ],
  subscriptions: [
    { name: "id", type: "integer" },
    { name: "plan_id", type: "integer" },
  ],
  plans: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
  ],
  orders: [
    { name: "id", type: "integer" },
    { name: "customer_id", type: "integer" },
    { name: "created_at", type: "timestamptz" },
  ],
  accounts: [
    { name: "id", type: "integer" },
    { name: "company_name", type: "text" },
    { name: "contract_value", type: "numeric" },
    { name: "headcount", type: "integer" },
  ],
};

// 18 duplicated invoice numbers and one triplicate: 39 rows, wide enough to exercise the grid.
export function duplicateRows(): Record<string, unknown>[] {
  const names = [
    "a.moreau",
    "l.bernard",
    "c.petit",
    "m.durand",
    "s.leroy",
    "j.roux",
    "e.fontaine",
    "n.garnier",
    "p.chevalier",
    "h.lambert",
    "r.faure",
    "t.mercier",
    "v.blanc",
    "g.guerin",
    "b.muller",
    "o.henry",
    "k.perrin",
    "d.morel",
    "f.girard",
  ];
  const rows: Record<string, unknown>[] = [];
  names.forEach((n, i) => {
    const copies = i === 7 ? 3 : 2;
    for (let k = 0; k < copies; k++) {
      rows.push({
        invoice_number: `INV-2610-${String(1040 + i * 7).padStart(4, "0")}`,
        customer_id: 10220 + i * 31,
        customer_email: `${n}@example.com`,
        amount_eur: Number((180 + ((i * 137) % 1900)).toFixed(2)),
        issued_at: `2026-10-${String(1 + ((i * 3) % 14)).padStart(2, "0")}T${String(8 + ((i + k) % 9)).padStart(2, "0")}:14:22Z`,
        copies,
      });
    }
  });
  return rows;
}

export function weekRows(): Record<string, unknown>[] {
  return Array.from({ length: 11 }, (_, w) => ({
    week: new Date(Date.UTC(2026, 7, 3 + w * 7)).toISOString().slice(0, 10),
    active_customers: 1180 + ((w * 97) % 260),
  }));
}

// Pending proposals the fake broker hands out one per poll: two reads and a write, which
// stays blocked until Write mode is armed.
export function proposals(): Proposal[] {
  const list: Omit<Proposal, "leaseId" | "leaseExpiresAt">[] = [
    {
      id: "req_d05e7a1b3c96",
      sql: SQL.plans,
      intent: "revenue per plan last quarter",
      createdAt: NOW - 25_000,
      expiresAt: NOW + 4.5 * MIN,
      sessionId: session(1).sessionId,
      session: session(1),
    },
    {
      id: "req_a3c1e0f2e917",
      sql: SQL.unpaid,
      intent: "list invoices that have no payment yet",
      createdAt: NOW - 12_000,
      expiresAt: NOW + 4.7 * MIN,
      sessionId: session(0).sessionId,
      session: session(0),
    },
    {
      id: "req_b84f21c07d55",
      sql: SQL.voidDup,
      intent: "mark the two duplicate invoices as void",
      createdAt: NOW - 6_000,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(0).sessionId,
      session: session(0),
    },
    // Past the default three: queue=5 shows the legend's two categories and an untraced output.
    {
      id: "req_c62d90e4a1f8",
      sql: SQL.contacts,
      intent: "list customer contacts with their account",
      createdAt: NOW - 4_000,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(1).sessionId,
      session: session(1),
    },
    {
      id: "req_e17b4c3d0a52",
      sql: SQL.points,
      intent: "list every contact point per customer",
      createdAt: NOW - 2_000,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(0).sessionId,
      session: session(0),
    },
    // queue=6 adds a statement no parser reads, on PostgreSQL and MySQL alike.
    {
      id: "req_f3a8d6b2c140",
      sql: SQL.unread,
      intent: "monthly payments read from the invoice JSON",
      createdAt: NOW - 1_000,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(1).sessionId,
      session: session(1),
    },
    // queue=7 adds a value in dollar quotes over two lines, which PostgreSQL alone reads.
    {
      id: "req_a9e4f7c25d31",
      sql: SQL.reminder,
      intent: "draft the overdue reminder",
      createdAt: NOW - 500,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(0).sessionId,
      session: session(0),
    },
    // queue=8 adds a statement holding characters that draw nothing or read as a plain space.
    {
      id: "req_b5d0c7e9f312",
      sql: SQL.hidden,
      intent: "delete the draft invoices",
      createdAt: NOW - 250,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(0).sessionId,
      session: session(0),
    },
    // queue=9 adds a write whose comment holds enough blank lines to overflow a capped box.
    {
      id: "req_c4e9a2d7f816",
      sql: SQL.padded,
      intent: "void the duplicate invoices",
      createdAt: NOW - 100,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(1).sessionId,
      session: session(1),
    },
    // queue=10 to 14 add a construct per engine that only its own lexing reads (engine=mysql for
    // the # comment, engine=sqlserver for the brackets), then two right-to-left values; queue=15
    // a lone CR inside a comment (engine=mysql or sqlite), queue=16 the same where a backslash-quote
    // refuses the cut (engine=mysql).
    ...(
      [
        ["req_c4e1a7d93b20", SQL.dollarRead, "read a note written with an apostrophe"],
        ["req_d8b3f6a01e47", SQL.dollarWrite, "rename the customer"],
        ["req_e2f9c5b7a614", SQL.hashWrite, "rename the customer and clear the phone"],
        ["req_f6a0d2e8c935", SQL.bracketWrite, "flag the customer and clear the phone"],
        ["req_a7c3e9b1d058", SQL.rtl, "record the transfer"],
        ["req_b3d7f1a9c062", SQL.crComment, "rename the customer, by hand"],
        ["req_c9e2a4f7b183", SQL.crPlain, "rename the customer, by hand, with a quote"],
      ] as const
    ).map(([id, sql, intent], k) => ({
      id,
      sql,
      intent,
      createdAt: NOW - 90 + k * 10,
      expiresAt: NOW + 4.9 * MIN,
      sessionId: session(1).sessionId,
      session: session(1),
    })),
  ];
  // The access button's cue: need=destructive swaps the default write for a DELETE, need=both
  // adds the DELETE after it.
  const purge = {
    id: "req_d7c3a0b9e641",
    sql: "DELETE FROM invoices WHERE status = 'draft' AND issued_at < '2026-01-01'",
    intent: "delete last year's draft invoices",
    createdAt: NOW - 5_000,
    expiresAt: NOW + 4.9 * MIN,
    sessionId: session(1).sessionId,
    session: session(1),
  };
  const need = scenario.need;
  if (need === "reads") {
    list[2].sql = SQL.active;
    list[2].intent = "active customers per week since August";
  }
  if (need === "upsert") {
    list[0] = {
      ...list[0],
      intent: "save the customer name",
      sql:
        engine === "sqlite"
          ? "INSERT OR REPLACE INTO customers (id, name) VALUES (42, 'Ana')"
          : engine === "mysql" || engine === "mariadb"
            ? "INSERT INTO customers (id, name) VALUES (42, 'Ana') # customer's name\nON DUPLICATE KEY UPDATE name = 'Ana'"
            : "INSERT INTO customers (id, name) VALUES (42, $$'$$) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name",
    };
  }
  // A read that runs straight from the card, with its last condition below the pane.
  if (params.has("long")) {
    const prefix = params.has("wrap") ? "INV-REVIEWS-202610" : "INV-2610";
    list[0].sql = `SELECT invoice_number, amount_eur
FROM invoices
WHERE status = 'open'
${Array.from({ length: Math.min(100, num("long", 40)) }, (_, i) => `AND invoice_number <> '${prefix}-${1000 + i}'`).join("\n")}
ORDER BY amount_eur DESC
LIMIT 20`;
    list[0].intent = "list the largest open invoices outside the review batch";
  }
  if (need === "destructive") list[2] = purge;
  if (need === "both") list.splice(3, 0, purge);
  return list
    .slice(0, scenario.queue + (need === "both" ? 1 : 0))
    .map((p) => ({ ...p, leaseId: `lease_${p.id}`, leaseExpiresAt: NOW + 30_000 }));
}

const fieldsOf = (rows: Record<string, unknown>[]) =>
  Object.keys(rows[0] ?? {}).map((name) => ({ name }));

// Today's decisions as this tab made them; the broker serves them as the newest Audit Trail
// entries, so Recently resolved lists them and their rows open from the kept copy.
export function seededHistory(): HistItem[] {
  const base = { connection: CONNECTION.connectionName };
  const dup = duplicateRows();
  const weeks = weekRows();
  const orders = orderRows();
  const items: HistItem[] = [
    {
      ...base,
      id: "req_4e1a9c07b2d3",
      status: "approved",
      note: `${dup.length} rows returned`,
      sql: SQL.dup,
      resolvedAt: NOW - 1.5 * MIN,
      session: session(0),
      intent: "find duplicate invoice numbers this month",
      result: capResult(dup, fieldsOf(dup)),
      sensitivity: { pii: true, value: false, client: false },
    },
    {
      ...base,
      id: "req_9d4b2e6a0c18",
      status: "approved",
      note: "2 rows changed",
      sql: SQL.voidDup,
      resolvedAt: NOW - 3 * MIN,
      session: session(0),
      intent: "mark the two duplicate invoices as void",
      result: { fields: [], rows: [], rowCount: 0, affectedRows: 2, truncated: false },
    },
    {
      // More rows than one page holds, and more than the agent was sent.
      ...base,
      id: "req_2c8a6e1f9b04",
      status: "approved",
      note: "12,400 rows returned",
      sql: SQL.cohort,
      resolvedAt: NOW - 3.5 * MIN,
      session: session(1),
      intent: "events since October 1",
      result: {
        ...capResult(eventRows(), [{ name: "id" }, { name: "kind" }, { name: "created_at" }]),
        rowCount: 12_400,
        truncated: true,
      },
      approval: { source: "human" },
    },
    {
      ...base,
      id: "req_6f3d0a9c2e71",
      status: "failed",
      note: "execution_unknown",
      sql: SQL.status,
      resolvedAt: NOW - 4 * MIN,
      session: session(1),
      intent: "list the invoice statuses in use",
    },
    {
      ...base,
      id: "req_91f0d2a6c4e8",
      status: "approved",
      note: "11 rows returned",
      sql: SQL.active,
      resolvedAt: NOW - 5 * MIN,
      session: session(1),
      intent: "active customers per week since August",
      result: capResult(weeks, fieldsOf(weeks)),
      // Synthetic evaluation, so the decided detail shows which evaluator decided and how.
      approval: {
        source: "automatic",
        evaluation: {
          provider: "typesafe",
          model: "jev-1.13.0",
          policy: "auto-v10",
          evaluatedAt: NOW - 5 * MIN - 2_000,
          sqlDigest: "4b1d9c0e7f3a2b6d8e1f0a9c5b7d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8be07a",
          eligible: true,
          reasons: [],
          probabilities: {
            personal_disclosure: 0.03,
            organization_disclosure: 0.04,
            secret_disclosure: 0.01,
            insufficient_context: 0.12,
          },
          thresholds: {
            personal_disclosure: 0.2,
            organization_disclosure: 0.15,
            secret_disclosure: 0.15,
            insufficient_context: 0.45,
          },
        },
      },
      // A heavy read Auto mode ran: the load check flagged it, the evaluator cleared it.
      heavy: true,
    },
    // Synthetic refusals, so the detail shows why Auto mode held a read: two questions over
    // their cutoffs, then a Custom server that answered with an error.
    {
      ...base,
      id: "req_7c41e09b2d55",
      note: "Declined",
      status: "rejected",
      declinedBy: "human",
      sql: SQL.notes,
      resolvedAt: NOW - 6 * MIN,
      session: session(0),
      intent: "customers with their latest support note",
      evaluation: {
        provider: "typesafe",
        model: "jev-1.13.0",
        policy: "auto-v10",
        evaluatedAt: NOW - 6 * MIN - 20_000,
        sqlDigest: "3f9a0c7e1b5d2a8f6c4e0b9d7a3f1c5e8b2d6a0f4c9e7b1d3a5f8c2e6b0d4a97",
        eligible: false,
        reasons: ["Potential personal disclosure", "Insufficient evaluation context"],
        probabilities: {
          personal_disclosure: 0.91,
          organization_disclosure: 0.06,
          secret_disclosure: 0.01,
          insufficient_context: 0.68,
        },
        thresholds: {
          personal_disclosure: 0.2,
          organization_disclosure: 0.15,
          secret_disclosure: 0.15,
          insufficient_context: 0.45,
        },
        builtIn: true,
      },
    },
    {
      ...base,
      id: "req_2d8f61c3a0e7",
      note: "Declined",
      status: "rejected",
      declinedBy: "human",
      sql: SQL.status,
      resolvedAt: NOW - 7 * MIN,
      session: session(1),
      intent: "invoice statuses, asked of the local evaluator",
      autoHold: {
        sent: true,
        reason: "Evaluator or metadata unavailable. Approve manually",
        failure: { stage: "http", status: 503 },
        model: "kev-latest",
      },
    },
    {
      ...base,
      id: "req_0b7d3e5f1a29",
      status: "rejected",
      note: "Only void the newer copy of each pair",
      reason: "Only void the newer copy of each pair",
      declinedBy: "human",
      sql: SQL.voidDup,
      resolvedAt: NOW - 8 * MIN,
      session: session(0),
      intent: "void the duplicate invoices",
      heavy: true,
    },
    {
      ...base,
      id: "req_c3a8e6f40d17",
      status: "failed",
      note: "column p.order_ref does not exist",
      sql: SQL.join,
      resolvedAt: NOW - 10 * MIN,
      session: session(0),
      intent: "join invoices to payments",
    },
    {
      ...base,
      id: "req_7d2b9f1e8c05",
      status: "approved",
      note: "3 rows returned",
      sql: SQL.cohort,
      resolvedAt: NOW - 24 * MIN,
      session: session(1),
      intent: "cohort sizes since August",
      result: { fields: [], rows: [], rowCount: 3, truncated: false },
    },
    {
      ...base,
      id: "req_e85f0a3b6d92",
      status: "expired",
      note: "expired",
      sql: SQL.status,
      resolvedAt: NOW - 31 * MIN,
      session: session(1),
      intent: "churned customers with their last order",
    },
    {
      ...base,
      id: "req_5a6c1f9e3b40",
      status: "approved",
      note: "4 rows returned",
      sql: SQL.status,
      resolvedAt: NOW - 43 * MIN,
      session: session(0),
      intent: "check the invoices.status values",
      result: { fields: [], rows: [], rowCount: 4, truncated: false },
    },
    {
      ...base,
      id: "req_2f9e7c4a1d63",
      status: "approved",
      note: "0 rows returned",
      sql: SQL.status,
      resolvedAt: NOW - 51 * MIN,
      session: session(0),
      intent: "count the archived invoices",
      result: { fields: [], rows: [], rowCount: 0, truncated: false },
    },
    {
      // More columns than any tab fits side by side, to enlarge.
      ...base,
      id: "req_8b1e4c7a2f60",
      status: "approved",
      note: `${orders.length} rows returned`,
      sql: SQL.orders,
      resolvedAt: NOW - 58 * MIN,
      session: session(0),
      intent: "orders this month with customer, billing and delivery details",
      result: capResult(orders, fieldsOf(orders)),
      sensitivity: { pii: true, value: false, client: true },
      approval: { source: "human" },
      heavy: true,
    },
  ];
  return items.slice(0, scenario.history);
}

// Decided requests the Audit Trail pages through, newest first: today's seeded results, a
// write whose returned count was never recorded, one with no count at all, then three weeks of
// older days, enough for several preview pages.
export function activity(): ActivityEntry[] {
  if (!scenario.audit) return [];
  const STATE: Record<HistItem["status"], ActivityEntry["state"]> = {
    approved: "approved",
    rejected: "rejected",
    failed: "failed",
    expired: "expired",
  };
  const out: ActivityEntry[] = seededHistory().map((h) => ({
    id: h.id,
    createdAt: h.resolvedAt - 40_000,
    decidedAt: h.resolvedAt,
    sessionId: h.session?.sessionId ?? "",
    harness: h.session?.harness ?? null,
    project: h.session?.project ?? null,
    sessionLabel: h.session?.sessionLabel ?? null,
    sql: h.sql,
    intent: h.intent ?? null,
    state: STATE[h.status],
    reason: h.reason ?? null,
    error: h.status === "failed" ? h.note : null,
    rowCount: h.result?.rowCount ?? null,
    affectedRows: h.result?.affectedRows ?? null,
    approval: h.approval,
    evaluation: h.evaluation,
    autoHold: h.autoHold,
    sensitivity: h.sensitivity,
    kept: Boolean(h.result?.rows.length),
    ...(h.declinedBy ? { declinedBy: h.declinedBy } : {}),
    ...(h.heavy ? { heavy: true } : {}),
  }));
  const s0 = session(0);
  const extra = (id: string, at: number, patch: Partial<ActivityEntry>): ActivityEntry => ({
    id,
    createdAt: at - 30_000,
    decidedAt: at,
    sessionId: s0.sessionId,
    harness: s0.harness,
    project: s0.project,
    sessionLabel: s0.sessionLabel,
    sql: SQL.voidDup,
    intent: "mark yesterday's test invoices as void",
    state: "approved",
    reason: null,
    error: null,
    rowCount: null,
    affectedRows: null,
    ...patch,
  });
  out.push(
    extra("req_9a71c0d4e2b8", NOW - 70 * MIN, { affectedRows: 2 }),
    extra("req_3c5e8f1a7b20", NOW - 95 * MIN, {
      sql: SQL.status,
      intent: "status counts from before the counts were recorded",
    }),
  );
  const pool: [ActivityEntry["state"], string, string, number | null][] = [
    ["approved", "find duplicate invoice numbers", SQL.dup, 37],
    ["approved", "active customers per week", SQL.active, 11],
    ["rejected", "void the duplicate invoices", SQL.voidDup, null],
    ["failed", "join invoices to payments", SQL.join, null],
    ["approved", "cohort sizes since August", SQL.cohort, 3],
    ["expired", "churned customers with their last order", SQL.status, null],
    ["cancelled", "list every invoice", SQL.status, null],
    ["approved", "check the invoices.status values", SQL.status, 4],
  ];
  for (let day = 1; day < 22; day++) {
    const n = 3 + ((day * 5) % 5);
    for (let k = 0; k < n; k++) {
      const [state, intent, sql, rowCount] = pool[(day * 3 + k) % pool.length];
      const s = session((day + k) % Math.max(2, scenario.agents));
      const decidedAt = NOW - day * DAY - (k + 1) * 9 * MIN;
      out.push({
        id: `req_${(0x51a0c0 + day * 97 + k * 13).toString(16)}9e2f`,
        createdAt: decidedAt - 40_000,
        decidedAt,
        sessionId: s.sessionId,
        harness: s.harness,
        project: s.project,
        sessionLabel: s.sessionLabel,
        sql,
        intent,
        state,
        reason: null,
        error: state === "failed" ? "column p.order_ref does not exist" : null,
        rowCount,
        affectedRows: null,
      });
    }
  }
  return out;
}

// 24 columns of every value type over 2,000 rows: more columns than any tab fits side by side.
export function orderRows(): Record<string, unknown>[] {
  const first = ["Camille", "Louis", "Chloe", "Mathis", "Sarah", "Jules", "Emma", "Nathan"];
  const last = ["Moreau", "Bernard", "Petit", "Durand", "Leroy", "Roux", "Fontaine", "Garnier"];
  const places = [
    ["FR", "Lyon"],
    ["FR", "Nantes"],
    ["BE", "Liege"],
    ["DE", "Koln"],
    ["ES", "Valencia"],
    ["IT", "Torino"],
  ];
  const states = ["paid", "shipped", "delivered", "refunded", "pending"];
  const at = (day: number, hour: number) =>
    new Date(Date.UTC(2026, 9, day, hour, (day * 7) % 60)).toISOString().slice(0, 19);
  return Array.from({ length: 2000 }, (_, i) => {
    const [country, city] = places[i % places.length];
    const status = states[i % states.length];
    const name = [first[i % first.length], last[(i * 3) % last.length]];
    const subtotal = 40 + ((i * 173) % 900);
    const tax = Math.round(subtotal * 20) / 100;
    const shipping = [0, 4.9, 9.9, 14.9][i % 4];
    const discount = i % 6 === 0 ? 10 : 0;
    const day = 1 + (i % 21);
    return {
      order_id: 480_000 + i,
      order_number: `ORD-2610-${String(30_000 + i).padStart(6, "0")}`,
      customer_id: 10_200 + ((i * 37) % 4000),
      customer_name: name.join(" "),
      customer_email: `${name.join(".").toLowerCase()}@example.com`,
      customer_phone: `+33 6 00 ${String(i % 100).padStart(2, "0")} ${String((i * 7) % 100).padStart(2, "0")} ${String((i * 13) % 100).padStart(2, "0")}`,
      billing_country: country,
      billing_city: city,
      shipping_method: ["standard", "express", "pickup point", "next day"][i % 4],
      tracking_number: status === "pending" ? null : `TRK${String(900_000_000 + i * 7919)}`,
      status,
      currency: "EUR",
      subtotal_eur: subtotal,
      tax_eur: tax,
      shipping_eur: shipping,
      discount_eur: discount,
      total_eur: Math.round((subtotal + tax + shipping - discount) * 100) / 100,
      items: 1 + (i % 7),
      is_gift: i % 9 === 0,
      coupon_code: discount ? "AUTUMN10" : null,
      created_at: at(day, 8 + (i % 11)),
      paid_at: status === "pending" ? null : at(day, 9 + (i % 11)),
      shipped_at: status === "paid" || status === "pending" ? null : at(Math.min(day + 1, 22), 14),
      metadata: { channel: ["web", "ios", "android"][i % 3], utm: i % 4 ? null : "newsletter-oct" },
    };
  });
}

// A result past one page of the grid, so its pager and position show in the result bar.
export function eventRows(): Record<string, unknown>[] {
  return Array.from({ length: 2000 }, (_, i) => ({
    id: 9_000_000 + i,
    kind: ["view", "click", "signup"][i % 3],
    created_at: new Date(Date.UTC(2026, 9, 1 + (i % 19), 10 + (i % 9))).toISOString().slice(0, 19),
  }));
}

// The rows the server keeps for today's seeded decisions, by request id; the preview broker
// seals them on request, the way the plugin did when it posted each decision.
export function keptResults(): Map<string, HistResult> {
  return new Map(
    seededHistory()
      .filter((h) => h.result?.rows.length)
      .map((h) => [h.id, h.result as HistResult]),
  );
}
