import clouds from "../../service/src/cloud-models.json";
import type { Change, Proposal } from "../../service/src/marks";
import type { FeedbackDraft } from "../../shared/src/feedback";
import type { Agent } from "../src/access";
import { askAgents, clients } from "../src/agents";
import type { Table } from "../src/diagram";
import type { Entry } from "../src/history";
import type { ImportList } from "../src/imports";
import type { Catalog, Model } from "../src/models";
import type { PermissionFinding } from "../src/permissions";
import type { Candidate, Profile } from "../src/profile";
import type { Result } from "../src/result-row";
import type { Review } from "../src/review";
import type { Tag } from "../src/tags";
import type { Signer } from "../src/trust";

// The homepage runs story=invoices, so changes to its fixtures affect the public demo.
// Use invented sessions, tables and addresses on example.com.

export const invoiceDemo = "story=invoices&view=pending&profiles=2";
const params = new URLSearchParams(
  typeof document === "undefined"
    ? invoiceDemo
    : (document.body.dataset.fixtures ?? location.search),
);
const invoices = params.get("story") === "invoices";
const flags = params.get("story") === "flags";

export function schemaCatalog(): Table[] {
  const shape = params.get("catalog");
  if (shape === "empty") return [];
  if (shape === "unavailable") throw Error("Catalog unavailable");
  const table = (
    schema: string,
    table: string,
    cols: [string, string][],
    refs: number[] = [],
  ): Table => ({
    schema,
    table,
    columns: [["id", "uuid"], ...cols],
    primaryKey: [0],
    partial: false,
    foreignKeys: refs.map((target, i) => ({ target, pairs: [[i + 1, 0]] })),
  });
  const tables = [
    table(
      "billing",
      "payments",
      [
        ["order_id", "uuid"],
        ["amount", "numeric"],
        ["paid_on", "date"],
      ],
      [4],
    ),
    table(
      "billing",
      "refunds",
      [
        ["payment_id", "uuid"],
        ["amount", "numeric"],
        ["reason", "text"],
      ],
      [0],
    ),
    table(
      "shop",
      "addresses",
      [
        ["customer_id", "uuid"],
        ["city", "text"],
        ["postcode", "text"],
      ],
      [3],
    ),
    table("shop", "customers", [
      ["email", "text"],
      ["country", "text"],
      ["joined_on", "date"],
    ]),
    table(
      "shop",
      "orders",
      [
        ["customer_id", "uuid"],
        ["ship_to_id", "uuid"],
        ["placed_on", "date"],
        ["total", "numeric"],
      ],
      [3, 2],
    ),
  ];
  if (shape === "columns") tables.push(table("shop", "tax_rates", [["rate", "numeric"]]));
  if (shape === "large" || shape === "small") {
    tables[3].columns.push(["last_order_id", "uuid"]);
    tables[3].foreignKeys.push({ target: 4, pairs: [[4, 0]] });
    for (const entity of ["discounts", "invoices", "items", "notes", "returns", "shipments"])
      tables.push(
        table(
          "shop",
          entity,
          [
            ["order_id", "uuid"],
            ["created_at", "timestamp with time zone"],
            ["description", "text"],
          ],
          [4],
        ),
      );
    tables.push(table("shop", "tax_rates", [["rate", "numeric"]]));
    if (shape === "large") {
      for (let i = 0; i < 41; i++) {
        const key = tables.length;
        const prefix = `region_${i + 10}`;
        tables.push(
          table("shop", `${prefix}_depots`, [["name", "text"]]),
          table("shop", `${prefix}_bins`, [["depot_id", "uuid"]], [key]),
          table(
            "shop",
            `${prefix}_stock`,
            [
              ["bin_id", "uuid"],
              ["quantity", "integer"],
            ],
            [key + 1],
          ),
          table("shop", `${prefix}_staff`, [["depot_id", "uuid"]], [key]),
          table(
            "shop",
            `${prefix}_transfers`,
            [
              ["stock_id", "uuid"],
              ["staff_id", "uuid"],
            ],
            [key + 2, key + 3],
          ),
          table("shop", `${prefix}_inventory_reconciliation_history`, [["summary", "text"]]),
        );
      }
    }
    const sorted = [...tables].sort((a, b) => a.table.localeCompare(b.table, "en"));
    sorted.sort((a, b) => a.schema.localeCompare(b.schema, "en"));
    for (const row of sorted)
      for (const fk of row.foreignKeys) fk.target = sorted.indexOf(tables[fk.target]);
    return sorted;
  }
  if (shape === "composite") {
    const rows = ["accounts", "subscriptions", "invoices", "refunds"].map(
      (name, i): Table => ({
        schema: "monthly_billing",
        table: name,
        columns: [
          ["tenant_id", "uuid"],
          ["account_id", "uuid"],
          ["created_on", "date"],
        ],
        primaryKey: [0, 1],
        partial: false,
        foreignKeys:
          i === 0
            ? []
            : [
                {
                  target: i === 1 ? 0 : 1,
                  pairs: [
                    [0, 0],
                    [1, 1],
                  ],
                },
              ],
      }),
    );
    rows[3].table = "refunded_business_subscriptions";
    rows[3].columns[1][0] = "customer_account_reference";
    return rows;
  }
  if (shape === "parallel") {
    tables[4].columns.push(["bill_to_id", "uuid"]);
    tables[4].foreignKeys.push({ target: 2, pairs: [[5, 0]] });
  }
  if (shape === "chain")
    return Array.from({ length: 48 }, (_, i) =>
      table(
        i === 47 ? "archive" : "shop",
        i === 1 || i === 47 ? "orders" : `batch_${i}`,
        [["parent_id", "uuid"]],
        i ? [i - 1] : [],
      ),
    );
  if (shape === "partial") {
    tables[1].columns.splice(1, 1);
    tables[1].foreignKeys = [];
    tables[0].partial = tables[1].partial = true;
  }
  if (shape === "cycle") {
    tables[3].columns.push(["last_order", "uuid"]);
    tables[3].foreignKeys.push({ target: 4, pairs: [[4, 0]] });
    tables.push(table("warehouse", "orders", [["note", "text"]]));
  }
  if (shape === "crowded" || shape === "paged") {
    for (let i = 0; i < (shape === "paged" ? 280 : 80); i++)
      tables.push(
        table(
          "warehouse",
          `batch_${100 + i}`,
          [
            ["order_id", "uuid"],
            ["amount", "numeric"],
          ],
          [4],
        ),
      );
  }
  if (shape === "paged") {
    tables[4].columns.push(["batch_id", "uuid"]);
    tables[4].foreignKeys.push({ target: tables.length - 1, pairs: [[5, 0]] });
  }
  if (shape === "names") tables.push(table('test.".schema', "<orders>", [['item&"part', "text"]]));
  return tables;
}
const company = {
  schema: "public",
  table: "customers",
  column: "company_name",
  property: "client_data" as const,
};
// Known columns, with no estimate to show.
const tableFacts = (schema: string, name: string, columns: string[]) => [
  { schema, name, columns, rows: null, rls: false, kind: null, indexes: [] },
];
const memberships = { schema: "public", table: "customer_memberships" };
const agreements = {
  schema: "billing",
  table: "international_subscription_agreements",
};
const members = { schema: "public", table: "memberships" };
const companyTable = { ...members, property: "client_data" as const, value: true };
const companyLeft = { ...members, column: "company_left", property: "client_data" as const };
type Adjusted = typeof memberships & {
  from?: string;
  select: string;
  columns: string[];
  end?: string;
  mark?: Change;
  marks?: Change[];
  hits?: PermissionFinding["hits"];
  excluded?: PermissionFinding["excluded"];
  concerns?: string[];
};
// What Adjust can find behind a flagged name.
const adjustCases: Record<string, Adjusted> = {
  renamed: {
    ...memberships,
    select: "account_id, company_left AS status",
    columns: ["account_id", "company_left"],
  },
  long: {
    ...agreements,
    select: "id, primary_billing_contact_email_address, company_membership_termination_date",
    columns: ["id", "primary_billing_contact_email_address", "company_membership_termination_date"],
    mark: {
      ...agreements,
      column: "primary_billing_contact_email_address",
      property: "personal_data",
      value: true,
    },
  },
  alias: {
    ...memberships,
    select: "account_id, left_at AS company_left",
    columns: ["account_id", "left_at"],
  },
  computed: {
    ...memberships,
    select: "status, count(*) AS company_total",
    columns: ["status"],
    end: " GROUP BY status",
  },
  warning: { ...memberships, select: "details->field", columns: ["details", "field"] },
  // The three starts of the approved design: no rule, a marked table, an earlier exception.
  left: { ...members, select: "company_left", columns: ["company_left"], concerns: ["company"] },
  marked: {
    ...members,
    select: "company_left",
    columns: ["company_left"],
    marks: [companyTable],
    hits: [companyTable],
  },
  legacy: {
    ...members,
    select: "company_left",
    columns: ["company_left"],
    marks: [companyTable, { ...companyTable, column: "company_left", value: false }],
    concerns: ["company"],
  },
  // The person said No for company_left, and another column still needs a look.
  excluded: {
    ...members,
    select: "company_left, email",
    columns: ["company_left", "email"],
    marks: [{ ...companyLeft, value: false, excluded: true }],
    excluded: [companyLeft],
    concerns: ["identity"],
  },
  homonyms: {
    ...members,
    select: "m.company_left, t.company_left AS team_left",
    from: "public.memberships m JOIN public.teams t ON t.id = m.team_id",
    columns: ["company_left"],
    marks: [{ ...companyLeft, value: false, excluded: true }],
    excluded: [companyLeft],
  },
};
const adjusted = adjustCases[(params.get("story") === "adjust" && params.get("case")) || ""];
const payCheck = {
  model: clouds.gemini.id,
  name: clouds.gemini.name,
  concerns: params.has("all") ? Object.keys(clouds.gemini.defaults) : ["money", "company"],
};
const singleFindings = {
  identity: ["email", "Check the contact address", "personal_disclosure"],
  money: ["salary", "Review pay", "personal_disclosure"],
  company: ["company_name", "Check the company name", "organization_disclosure"],
  secret: ["access_token", "Check the access token", "secret_disclosure"],
  unknown: ["notes", "Read the notes", "insufficient_context"],
} as const;
const payColumns =
  params.has("all") || params.has("previous")
    ? Object.values(singleFindings).map(([column]) => column)
    : ["salary", "company_name"];
const payIds = Array.from({ length: params.has("long") ? 25 : 1 }, (_, i) => `id = ${42 + i}`);
const pay = `SELECT ${payColumns.join(", ")} FROM public.customers WHERE ${payIds.join("\n  OR ")}`;
const num = (key: string, fallback: number) => {
  const raw = params.get(key);
  return raw === null || Number.isNaN(Number(raw)) ? fallback : Number(raw);
};

const automaticRead = num("judging", 0) > 0 && num("auto", 0) === 1;
export const scenario = {
  ask: params.get("ask"),
  // A second agent for Ask, "two" with Codex in the conversation, "claude" with Claude.
  agent: params.get("agent"),
  manual: params.has("manual"),
  view: params.get("view") ?? (automaticRead ? "pending" : null),
  model: params.get("model"),
  stage: params.get("stage"),
  // With ask=place, how many answered questions stand above the request, and what is played there.
  turns: num("turns", 6),
  play: params.get("play"),
  // With ask=wide, the size of the result.
  columns: num("columns", 8),
  rows: num("rows", 1),
  local: params.get("local") === "1",
  imports: params.get("imports") ?? (params.get("view") === "import" ? "standard" : null),
  invoices,
  // 0 opens on the first connection screen.
  bank: params.get("bank"),
  databases: num("databases", 3),
  switchFailure: params.get("switchFailure"),
  profiles: params.has("bank") ? 4 : Math.min(num("profiles", 2), 3),
  lastConnection: num("lastConnection", 0),
  agents: num("agents", 2),
  sessions: num("sessions", 1),
  tables: num("tables", 4),
  longNames: params.has("longNames"),
  peers: params.has("peers"),
  queue: num("queue", params.has("ask") ? 0 : automaticRead || invoices ? 1 : 3),
  history: num("history", params.has("ask") ? 0 : invoices ? 5 : 12),
  audit: params.get("audit"),
  // 1 shows a running read. Larger values set the elapsed seconds.
  running: num("running", 0),
  // The waiting requests come together, this many milliseconds after the window opens.
  arrive: num("arrive", 0),
  autoStopMinutes: num("autoStopMinutes", invoices ? 5 : 0),
  // How long an approved read runs before its result comes back.
  delay: num("delay", automaticRead ? 3000 : 800),
  auto: num("auto", 0),
  mode:
    params.get("mode") === "destructive"
      ? ("destructive" as const)
      : params.get("mode") === "write"
        ? ("write" as const)
        : ("read" as const),
  lock: params.get("lock"),
  health: params.get("health"),
  // With profiles=0 and view=test, exercise a failed connection test.
  cause: params.get("cause"),
  changeUser: params.get("changeUser"),
  invalid: params.get("invalid"),
  tlsOff: params.has("tlsOff"),
  requireTls: params.has("requireTls"),
  // With view=url, the mode the pasted URL asks for, if any, and the options the host leaves out.
  url: params.get("url"),
  add: params.has("add"),
  weak: params.has("weak"),
  ignored: params.get("ignored")?.split(",") ?? [],
  // What a refused server shows to a test in the form: offer, blank (no password typed), long, self, missing, unproven or
  // change. With profiles, the test runs on the first saved connection.
  trust: params.get("trust"),
  // The first saved connection already trusts an authority.
  trusted: params.has("trusted"),
  // With health=failed, whether the commands before it wrote anything.
  output: params.has("output"),
  remote: params.has("remote"),
  commands: Math.max(0, Math.min(20, num("commands", 0))),
  changes: params.get("changes"),
  sharing: num("sharing", 1),
  settings: params.get("settings"),
  service: params.get("service") ?? "running",
  update: params.get("update") ?? "current",
  judging: num("judging", 0),
  finding: params.get("finding"),
  // A menu command sent once the window is up: settings, agents, connect, about, checkUpdate.
  open: params.get("open"),
  usage: params.get("usage"),
  sound: params.get("sound"),
  soundBlocked: params.get("sound") === "muted" || params.get("soundBlocked") === "1",
  first: params.get("first"),
  // With view=ask, plays an absence of a minute: return, stays, reply, hidden, next, own or notification. `order` changes the first tab instead.
  away: params.get("away"),
  drafts: num("drafts", 0),
  feedback: params.get("feedback"),
  kev: params.get("kev") ?? "unavailable",
  // How long the slow answers take: a database login, a model's key, files to remove.
  wait: num("wait", automaticRead ? 3500 : 0),
  // 1 adds an agent proposal, 2 a Remember mode recommendation.
  marks: num("marks", 0),
};

export function importList(view: string): ImportList {
  if (view === "unreadable") return { error: "unreadable" };
  if (view === "unknown") return { error: "unknownFormat" };
  return {
    connections: candidates(view),
    leftOut: ["standard", "mixed", "empty", "partial"].includes(view),
    truncated: view === "limited" || view === "partial",
  };
}

function candidates(view: string): Candidate[] {
  const row = (name: string, changes?: Partial<Candidate>): Candidate => {
    const database = name.toLowerCase().replaceAll(" ", "_");
    return {
      name,
      host: `${database.replaceAll("_", "-")}.example.com`,
      port: 5432,
      database,
      user: "analyst",
      tls: "require",
      readOnly: true,
      caCertificate: false,
      clientCertificate: false,
      ...changes,
    };
  };
  const first = row("Atlas");
  if (view === "one") return [first];
  if (view === "many" || view === "limited" || view === "partial") {
    if (view !== "many")
      return Array.from({ length: view === "limited" ? 500 : 493 }, (_, i) =>
        row(`Store ${i + 1}`),
      );
    return ["Atlas", "Books", "Catalog", "Events", "Ledger", "Orders", "Search", "Store"].flatMap(
      (name) => ["", "Dev", "QA", "Stage", "Test"].map((env) => row(`${name} ${env}`.trim())),
    );
  }
  if (view === "mixed")
    return [
      first,
      row("Orders", { database: "", readOnly: false }),
      row("Billing", { host: "billing.db.example.com", user: "gatekeeper_test" }),
      row("Archive", {
        tls: "verify-full",
        caCertificate: true,
        clientCertificate: true,
      }),
      row("Local", { host: "localhost", tls: "disable" }),
    ];
  if (view === "empty" || view === "blank") return [];
  if (view === "incomplete") return [row("Atlas", { port: null }), row("Atlas")];
  return [first, row("Orders", { readOnly: false }), row("Ledger")];
}

export function feedbackDrafts(): FeedbackDraft[] {
  const paragraph =
    "When I return to the list in Audit Trail, I lose my place. I have to scroll through the same entries again to compare two decisions.\n\nTo reproduce it, narrow the window until the list and the details appear one at a time. Open Audit Trail and scroll down to an earlier day. Open an entry and choose Back to the list.\n\n";
  const long =
    paragraph.repeat(scenario.feedback === "overflow" ? 6 : 1) +
    "The first entry for today appears at the top. I expected to see the entry I had just closed, with the next one still below it.\n\nIt also happens if I go back with Escape. When I widen the window enough to see both panes, the list stays where I left it.";
  const rows: FeedbackDraft[] = [
    {
      id: 1,
      agent: clients["codex-cli"],
      harness: "codex-cli",
      kind: "Bug report",
      title: "Audit Trail loses my place when I go back",
      description:
        scenario.feedback === "long" || scenario.feedback === "overflow"
          ? long
          : "In a narrow window, I opened an older entry in Audit Trail and chose Back to the list.\n\nThe list jumped to the top. I expected to return to the entry I had just closed.",
      includeVersions: true,
    },
    {
      id: 2,
      agent: clients["claude-code"],
      harness: "claude-code",
      kind: "Feature idea",
      title: "Filter Audit Trail by agent",
      description:
        "I often compare decisions from one agent. A filter next to the date would let me see just that agent’s requests without changing connections.",
      includeVersions: true,
    },
    {
      id: 3,
      agent: "",
      harness: "codex-cli",
      kind: "Feedback",
      title: "The new connection colors help",
      description: "I can tell my connections apart even with the sidebar closed.",
      includeVersions: true,
    },
  ];
  return rows.slice(0, scenario.drafts);
}

export const NOW = Date.now();
export const MIN = 60_000;
const DAY = 86_400_000;

const CONNECTIONS = [
  { name: "Billing", database: "billing" },
  { name: "Analytics", database: "analytics" },
  { name: "Warehouse", database: "warehouse" },
] as const;

const signer = (name: string, digest: string, selfSigned = false): Signer => ({
  name,
  organization: "Example Cloud",
  from: Date.UTC(2025, 0, 1) / 1000,
  until: Date.UTC(2034, 11, 31) / 1000,
  digest,
  selfSigned,
});
const first =
  "2E 4B F7 91 A0 85 61 A3 32 9C B4 59 7D 20 57 EB B1 A5 C7 08 F3 0F C0 66 B6 3D 8A E0 4D 91 4A D0";
export const signers = {
  root: signer("Example Cloud Root CA", first),
  next: signer(
    "Example Cloud Root CA 2",
    "B3 89 6A F7 A9 9F 02 71 3D 87 4A 5C 16 31 EC 7B 02 45 AA 0D 6E 5C B0 E3 65 67 62 F1 36 42 D2 15",
  ),
  long: signer(
    "Example Cloud Database Services Europe Central Root Certificate Authority 2026",
    first,
  ),
  self: signer("", first, true),
};

export function tagBank(): Tag[] {
  if (typeof document !== "undefined" && document.body.dataset.fixtures === invoiceDemo) {
    return [
      { id: "tag-0", name: "Prod", color: "Honey" },
      { id: "tag-1", name: "Dev", color: "Sky" },
    ];
  }
  const names = [
    scenario.bank === "marks" ? "Lab" : "Prod",
    scenario.bank === "marks" ? "Mirror" : scenario.bank === "pairs" ? "West" : "Dev",
    "Recette",
    "Archives",
    "Formation",
    "Interne",
    "Europe",
    "Tests",
    "Aperçu",
    "Nord",
    "Sud",
    "Ouest",
    "Est",
    "Factures",
    "Rapports",
    "Comptabilité",
    "Migration",
    "Support",
    "Équipe A",
    "Équipe B",
  ];
  const colors = ["Rose", "Mint", "Honey", "Iris", "Sky", "Graphite"] as const;
  const count =
    scenario.bank === "twenty"
      ? 20
      : scenario.bank === "one"
        ? 1
        : scenario.bank === "first" || !scenario.bank
          ? 0
          : 4;
  return names.slice(0, count).map((name, i) => ({
    name: scenario.longNames && i < 2 ? `Europe Ouest 00${i + 1}` : name,
    color: colors[i % 6],
    id: `tag-${i}`,
  }));
}

export function profiles(): Profile[] {
  const tags = tagBank();
  const connections =
    scenario.bank === "marks"
      ? [
          "Harbor",
          "Willow",
          "Harbor North",
          "Willow North",
          "Island II",
          "Island IN",
          "Élan",
          "Étoile",
          "7",
          "Atlas",
        ].map((name) => ({ name, database: "demo" }))
      : scenario.bank === "pairs"
        ? ["Harbor", "Mill", "Élan", "Harbor North", "Mill North"].map((name) => ({
            name,
            database: "demo",
          }))
        : scenario.bank
          ? [0, 1, 2, 3].map((i) => ({
              name:
                i >= 2
                  ? "Atlas"
                  : i === 1 && !tags.length
                    ? "Billing (Dev)"
                    : scenario.longNames
                      ? "Billing International Europe"
                      : "Billing",
              database: i >= 2 ? "atlas" : "billing",
            }))
          : scenario.view === "order"
            ? ["Billing", "Production", "Dev"].map((name) => ({
                name,
                database: name.toLowerCase(),
              }))
            : CONNECTIONS.slice(0, scenario.profiles);
  return connections.map((c, i) => ({
    tag: i < 2 ? tags[i] : i === 2 && scenario.bank === "shared" ? tags[0] : undefined,
    name:
      (!scenario.bank && scenario.longNames && !i) || (scenario.peers && i === 1)
        ? "Billing Operations"
        : c.name,
    host: `${c.database}.db.example.com`,
    port: 5432,
    database: c.database,
    defaultDatabase: c.database,
    activation: crypto.randomUUID(),
    user: "gatekeeper_test",
    tls: scenario.requireTls ? "require" : "verify-full",
    settings: {
      schemaAccess: i === 0 && !!scenario.sharing,
      recentlyResolved: 20,
      autoStopMinutes: scenario.autoStopMinutes,
    },
    profileId: scenario.lastConnection ? crypto.randomUUID() : `profile-${i + 1}`,
    destinationRevision: scenario.lastConnection ? crypto.randomUUID() : `rev-${i + 1}`,
    editId: scenario.lastConnection ? crypto.randomUUID() : `edit-${i + 1}-0`,
    readOnly: scenario.lock === "profile" || i === 3,
    hasPassword: !scenario.requireTls,
    ...(!i && scenario.trust === "name-default"
      ? { host: "localhost", serverName: "db.example.com" }
      : {}),
    ...(!i && scenario.trusted
      ? { caName: signers.root.name, trusted: signers.root }
      : { caName: null }),
  }));
}

const CLIENTS = ["claude-code", "codex-cli", "opencode"] as const;
const TASKS = [
  "Quarterly revenue",
  "Invoice review",
  "Customer retention",
  "Backfill the October exports",
  "Audit unused indexes",
  "Reconcile refunds with the payment provider",
];

export function session(i: number) {
  const agent = Math.floor(i / Math.max(1, scenario.sessions)) % Math.max(1, scenario.agents);
  const harness = CLIENTS[agent % CLIENTS.length];
  const name = clients[harness];
  const number = Math.floor(agent / CLIENTS.length) + 1;
  function label() {
    if (params.get("labels") === "none") return null;
    if (params.get("labels") === "same") return TASKS[0];
    if (scenario.longNames)
      return "Compare quarterly revenue across subscription plans and reconcile outstanding invoices before the annual review";
    return invoices && !i ? "Investigate duplicate invoices" : TASKS[i % TASKS.length];
  }
  return {
    sessionId: `sess_${(0x8f2c1d07 + i * 7919).toString(16)}`,
    harness,
    project: number === 1 ? name : `${name} ${number}`,
    sessionLabel: label(),
  };
}

export const askName = (client: string) => `${askAgents[client]} in Ask`;

export function agents(list: Profile[]): Agent[] {
  if (params.has("askAgents")) {
    const claude: Agent = {
      id: "ask-claude",
      name: askName("claude"),
      client: "claude",
      ask: true,
      sessions: [],
      allowed: [],
    };
    if (list.length) {
      const [{ profileId, destinationRevision }] = list;
      const generation = "grant-ask-claude";
      claude.allowed.push({ profileId, destinationRevision, generation });
      claude.sessions.push({
        sessionId: "chat-9",
        label: "Shipping backlog",
        version: "0.1.0",
        active: NOW,
        seen: NOW,
        targets: [generation],
      });
    }
    return [
      { id: "ask-codex", name: askName("codex-cli"), client: "codex-cli", ask: true },
      { id: "codex", name: clients["codex-cli"], client: "codex-cli", ask: false },
      claude,
      { id: "claude", name: clients["claude-code"], client: "claude-code", ask: false },
    ].map((agent) => ({ sessions: [], allowed: [], ...agent }));
  }
  return Array.from({ length: scenario.agents }, (_, i) => {
    const start = i * Math.max(1, scenario.sessions);
    const s = session(start);
    const allowed = list.map((p) => ({
      generation: `grant-${i}-${p.profileId}`,
      profileId: p.profileId,
      destinationRevision: p.destinationRevision,
    }));
    return {
      id: `agent-${i + 1}`,
      name: s.project,
      client: s.harness,
      sessions: Array.from({ length: scenario.sessions }, (_, j) => {
        const { sessionId, sessionLabel } = session(start + j);
        return {
          sessionId,
          label: sessionLabel,
          version: params.get("clientVersion"),
          active: (i + j) % 3 === 0 ? Date.now() - 10_000 : NOW - (4 + (i + j) * 3) * MIN,
          seen: Date.now() - 5_000,
          targets: allowed.map((g) => g.generation),
        };
      }),
      allowed,
      ...(params.has("retained") &&
        list.length && {
          inactive: [
            {
              profileId: list[0].profileId,
              destinationRevision: "previous",
              generation: "other",
              database: "analytics",
            },
          ],
        }),
    };
  });
}

const ids = params.has("long") ? Array.from({ length: 100 }, (_, i) => 101 + i).join(", ") : "";

export const SQL = {
  check: `SELECT id, invoice_number, amount_eur, billing_email
FROM invoices
WHERE invoice_number IN ('INV-1042', 'INV-1081')`,
  void: `UPDATE invoices
SET status = 'void'
WHERE id IN (411, 518) AND status = 'open'
RETURNING id, status`,
  plans: `SELECT p.name AS plan, SUM(i.amount_eur) AS revenue_eur
FROM invoices i
JOIN subscriptions s ON s.id = i.subscription_id
JOIN plans p ON p.id = s.plan_id
WHERE i.issued_at >= '2026-07-01' AND i.issued_at < '2026-10-01'${ids ? ` AND i.id IN (${ids})` : ""}
GROUP BY p.name
ORDER BY revenue_eur DESC`,
  unpaid: `SELECT i.invoice_number, i.amount_eur, i.issued_at
FROM invoices i
LEFT JOIN payments p ON p.invoice_id = i.id
WHERE p.id IS NULL
ORDER BY i.issued_at DESC
LIMIT 100`,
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
  status: "SELECT status, COUNT(*) AS invoices FROM invoices GROUP BY status",
  contacts: `SELECT c.email, a.company_name, a.contract_value, a.headcount
FROM customers c
JOIN accounts a ON a.id = c.account_id
WHERE c.phone LIKE '+33%'`,
  notes:
    "SELECT c.email, n.body FROM customers c JOIN support_notes n ON n.customer_id = c.id ORDER BY n.created_at DESC LIMIT 50",
};

const PENDING: [keyof typeof SQL, string][] = [
  ["plans", "revenue per plan last quarter"],
  ["unpaid", "list invoices that have no payment yet"],
  ["contacts", "list customer contacts with their account"],
  ["dup", "find duplicate invoices this month"],
  ["notes", "read the latest support notes"],
];

const update = {
  intent: "Update spring prices",
  sql: `UPDATE items SET price = 12.00 WHERE id IN (${ids || "101, 102"})`,
};
const returning = { ...update, sql: `${update.sql} RETURNING id, price;` };
const del = {
  intent: "Remove expired offers",
  sql: `DELETE FROM offers WHERE ends_at < CURRENT_DATE${ids ? ` AND id IN (${ids})` : ""};`,
};
const next = {
  intent: "Set the summer discount",
  sql: "UPDATE offers SET discount = 0.15 WHERE id = 351;",
};
const unknown = {
  intent: "Update the first two prices",
  sql: "UPDATE items\nSET price = 12.00\nORDER BY id LIMIT 2;",
};
const changes = [
  { ...returning, verdict: "write" as const },
  { ...del, verdict: "destructive" as const },
  { ...unknown, verdict: "unknown" as const },
  { ...next, verdict: "write" as const },
];
const receipts: [{ sql: string; intent: string }, number | null, number | null, string?][] = [
  [returning, 2, 2],
  [{ ...update, sql: `${update.sql};` }, 2, 0],
  [
    { intent: "Retire the winter offer", sql: "UPDATE offers SET active = false WHERE id = 82;" },
    0,
    0,
  ],
  [
    { intent: "Index offer dates", sql: "CREATE INDEX offers_end ON offers (ends_at);" },
    null,
    null,
  ],
  [
    {
      intent: "Reprice the full catalog",
      sql: "UPDATE items SET price = 12.00 RETURNING id, price;",
    },
    12500,
    12500,
  ],
  [
    { intent: "Adjust the sale price", sql: "UPDATE items SET price = 9.00 WHERE id = 184;" },
    null,
    null,
    "The query failed at execution.",
  ],
  [
    {
      intent: "Reprice featured items",
      sql: "UPDATE items SET price = 18.00 WHERE featured RETURNING id, price;",
    },
    3,
    3,
  ],
  [
    {
      intent: "Extend the flash sale",
      sql: "UPDATE offers SET ends_at = CURRENT_DATE + 2 WHERE id = 443;",
    },
    null,
    null,
    "execution_unknown",
  ],
];
const mismatch: (typeof receipts)[number] = [
  { intent: "Update the order status", sql: "UPDATE orders SET status = 'paid' WHERE id = 81;" },
  null,
  null,
  "The connection check failed or approval authority changed before execution.",
];
const paid: (typeof receipts)[number] = [
  {
    sql: "UPDATE invoices SET status = 'paid' WHERE id IN (304, 316, 323)",
    intent: "Mark three invoices as paid",
  },
  3,
  0,
];

export function reviews(list: Profile[]): Review[] {
  const [first, second] = list;
  if (!first) return [];
  const rows: Review[] = Array.from({ length: scenario.queue }, (_, i) => {
    const count =
      i === 0 &&
      (params.get("story") === "count" || (automaticRead && scenario.finding === "clear"));
    const [key, intent] = count
      ? (["status", "Count invoices by status"] as const)
      : (automaticRead || invoices) && i === 0
        ? (["check", "Check two duplicate invoices"] as const)
        : PENDING[i % PENDING.length];
    const s = session(i);
    return {
      id: `req_${(0xd05e7a1b3c96 + i * 104729 + (count ? 1 : 0)).toString(16)}`,
      reference: `ref-${i + 1}`,
      profileId: first.profileId,
      destinationRevision: first.destinationRevision,
      ...(scenario.changes
        ? changes[
            (i + (scenario.changes === "unknown" ? 2 : scenario.changes === "delete" ? 1 : 0)) %
              changes.length
          ]
        : { sql: SQL[key], intent, verdict: "read" as const }),
      createdAt: NOW - (25 - i * 4) * 1000,
      expiresAt: NOW + (4.5 + i * 0.1) * MIN,
      sessionId: s.sessionId,
      session: s,
      facts: null,
      ...(scenario.changes && scenario.changes !== "unknown" && i === 0
        ? {
            permissions: {
              hits: [
                {
                  schema: "public",
                  table: scenario.changes === "delete" ? "offers" : "items",
                  property: "client_data" as const,
                },
              ],
              unresolved: false,
            },
          }
        : {}),
      ...(scenario.marks && i === 0
        ? {
            permissions: {
              hits: [],
              unresolved: false,
              columns: [{ schema: "public", table: "customers", column: "email" }],
            },
          }
        : {}),
      decision: null,
    };
  });
  const single = Object.entries(singleFindings).find(([id]) => id === scenario.finding);
  if (single && rows[0]) {
    const [id, [column, intent, previous]] = single;
    Object.assign(rows[0], {
      sql: `SELECT ${column} FROM public.customers WHERE id = 42`,
      facts: tableFacts("public", "customers", ["id", column]),
      intent,
      permissions: {
        unresolved: false,
        columns: [{ schema: "public", table: "customers", column }],
        hits: [],
      },
      decision: { ...payCheck, concerns: [params.has("previous") ? previous : id] },
    });
  }
  if (flags && rows[0]) {
    const columns = payColumns.map((column) => ({
      schema: "public",
      table: "customers",
      column,
    }));
    Object.assign(rows[0], {
      sql: pay,
      facts: tableFacts("public", "customers", ["id", ...payColumns]),
      intent: "Review pay",
      permissions: { unresolved: false, columns, hits: [company] },
      decision: payCheck,
    });
  }
  if (adjusted && rows[0]) {
    const { schema, table, select, columns, end = "", concerns, excluded } = adjusted;
    const { from = `${schema}.${table}` } = adjusted;
    const teams = { schema: "public", table: "teams" };
    const joined = adjusted.from ? ["id", "company_left"] : [];
    Object.assign(rows[0], {
      intent: "Check recent departures",
      sql: `SELECT ${select} FROM ${from}${end}`,
      facts: [
        ...tableFacts(schema, table, joined.length ? [...columns, "team_id"] : columns),
        ...(joined.length ? tableFacts(teams.schema, teams.table, joined) : []),
      ],
      permissions: {
        unresolved: false,
        columns: [
          ...columns.map((column) => ({ schema, table, column })),
          ...joined.map((column) => ({ ...teams, column })),
        ],
        excluded,
        hits: adjusted.hits ?? (adjusted.mark ? [adjusted.mark] : []),
      },
      ...(concerns && { decision: { ...payCheck, concerns } }),
    });
  }
  if (params.get("story") === "review" && rows[0]) {
    const long = params.has("long");
    const table = long ? "international_customer_service_representatives" : "customers";
    const names = [
      "email",
      long ? "primary_billing_contact_phone_number" : "phone",
      "company_name",
    ];
    const columns = names.map((column) => ({
      schema: "public",
      table,
      column,
    }));
    const model = { model: "gemini-decision-2", name: "Gemini Decision" };
    Object.assign(rows[0], {
      intent: "Find customer contacts",
      sql: `SELECT ${names.join(", ")}, details->field FROM public.${table}`,
      facts: [
        {
          schema: "public",
          name: table,
          rows: 4_200_000,
          columns: [...names, "details", "field"],
          rls: false,
          kind: null,
          indexes: [],
        },
      ],
      permissions: {
        unresolved: false,
        columns,
        hits: columns.map((c) => ({
          ...c,
          property: c.column === "company_name" ? "client_data" : "personal_data",
        })),
      },
      decision: {
        ...model,
        concerns: long ? Object.keys(clouds.gemini.defaults) : ["identity", "company"],
      },
    });
    if (rows[1])
      Object.assign(rows[1], {
        intent: "Check monthly totals",
        sql: "SELECT total FROM public.monthly",
        hold: { kind: "view", name: "public.monthly" },
        decision: { ...model, concerns: [] },
      });
    if (rows[2])
      Object.assign(rows[2], {
        intent: "Check an order total",
        sql: "SELECT public.order_total(42)",
        hold: { kind: "custom", name: "public.order_total" },
        decision: { ...model, concerns: [] },
      });
    if (rows[3])
      Object.assign(rows[3], {
        intent: "Add up the 2019 orders",
        sql: "SELECT sum(total) FROM public.orders WHERE year = 2019",
        hold: { kind: "foreign", name: "archive.orders_2019" },
        decision: { ...model, concerns: [] },
      });
    if (rows[4])
      Object.assign(rows[4], {
        intent: "Check the time zone",
        sql: "SELECT current_setting('TimeZone') AS tz",
        hold: { kind: "function", name: "current_setting" },
        decision: { ...model, concerns: [] },
      });
  }
  if (scenario.running && rows[0]) {
    rows[0].startedAt = NOW - (scenario.running > 1 ? scenario.running * 1000 : 4_000);
    rows[0].createdAt = Math.min(rows[0].createdAt, rows[0].startedAt - 1000);
    rows[0].limitMs = scenario.autoStopMinutes * MIN;
  }
  if (second && scenario.queue)
    rows.push({
      ...rows[0],
      id: "req_5b0e2c7d9a14",
      reference: "ref-other",
      profileId: second.profileId,
      destinationRevision: second.destinationRevision,
      sql: SQL.active,
      verdict: "read",
      intent: "weekly active customers since August",
      ...(invoices && { session: session(1), sessionId: session(1).sessionId }),
      startedAt: undefined,
    });
  return rows;
}

export function voidDuplicates(read: Review): Review {
  const now = Date.now();
  return {
    ...read,
    reference: "ref-void",
    id: "req_ae3229dc4f01",
    createdAt: now,
    expiresAt: now + 5 * MIN,
    startedAt: undefined,
    sql: SQL.void,
    intent: "Void two duplicate invoices",
    verdict: "write",
  };
}

const DECIDED: [keyof typeof SQL, string, Entry["state"], string | null][] = [
  ["dup", "find duplicate invoices this month", "approved", null],
  ["active", "weekly active customers since August", "approved", null],
  ["status", "count invoices per status", "approved", null],
  ["notes", "read the latest support notes", "rejected", "Ask for the ticket ids first"],
  ["plans", "revenue per plan last quarter", "approved", null],
  ["unpaid", "list invoices that have no payment yet", "expired", null],
];

export function history(list: Profile[]): Entry[] {
  const [first] = list;
  if (!first) return [];
  return Array.from({ length: scenario.history }, (_, i) => {
    const [key, intent, state, reason] = DECIDED[i % DECIDED.length];
    const s = session(scenario.audit ? Math.floor(i / 2) % 8 : invoices ? i : i + 1);
    // Two a day for the latest ones, then spread over the past weeks.
    const decidedAt = scenario.audit
      ? auditTime(i)
      : NOW - (i < 6 ? (i * 47 + 3) * MIN : (i - 4) * DAY);
    const sql =
      flags && i === 0
        ? pay
        : scenario.usage === "columns" && i === 0
          ? "SELECT 1, 2 AS total, 3"
          : SQL[key];
    const rows = state === "approved" ? result(sql) : null;
    const receipt =
      scenario.changes === "user" && i === 0
        ? mismatch
        : invoices && i === 0
          ? paid
          : scenario.changes &&
            receipts[
              (i + (scenario.changes === "uncertain" ? 7 : scenario.changes === "error" ? 5 : 0)) %
                receipts.length
            ];
    return {
      id: `req_${(0xa3c1e0f2e917 + i * 15485863).toString(16)}`,
      createdAt: decidedAt - 40_000,
      decidedAt,
      sessionId: s.sessionId,
      harness: s.harness,
      project: s.project,
      sessionLabel: s.sessionLabel,
      sql,
      intent: sql === pay ? "Review pay" : sql === SQL[key] ? intent : "Check three values",
      ...(flags &&
        i === 0 && {
          sensitivity: {
            marks: ["client_data" as const],
            check: params.has("previous")
              ? {
                  model: clouds.jev.previous,
                  name: clouds.jev.name,
                  policy: "sql-v6",
                  concerns: [
                    "personal_disclosure",
                    "organization_disclosure",
                    "action_danger",
                    "secret_disclosure",
                    "insufficient_context",
                  ],
                }
              : { ...payCheck, policy: clouds.policy },
          },
        }),
      ...(flags && i === 1 && { sensitivity: { pii: true, client: true, value: true } }),
      state,
      approval: state === "approved" ? { source: "human" as const } : undefined,
      reason,
      error: null,
      rowCount: rows?.rowCount ?? null,
      affectedRows: null,
      kept: state === "approved" && sql !== pay,
      declinedBy: state === "rejected" ? "human" : undefined,
      reasonTyped: state === "rejected" ? true : undefined,
      verdict: "read" as const,
      sentCount: rows?.rows.length ?? null,
      truncated: false,
      ...(receipt
        ? {
            ...receipt[0],
            verdict: receipt[0].sql.startsWith("CREATE")
              ? ("destructive" as const)
              : ("write" as const),
            state: receipt[3] ? ("failed" as const) : ("approved" as const),
            approval: { source: "human" as const },
            error: receipt[3] ?? null,
            reason: null,
            affectedRows: receipt[1],
            rowCount: receipt[2],
            kept:
              receipt === mismatch ||
              receipt[3] === "The query failed at execution." ||
              (!!receipt[2] && receipt[2] !== 3),
            truncated: receipt[2] === 12500,
            sentCount: Math.min(10000, receipt[2] ?? 0),
          }
        : {}),
    };
  });
}

function auditTime(i: number) {
  const date = new Date(NOW);
  date.setDate(date.getDate() - Math.floor(i / 3) - (scenario.audit === "empty" ? 9 : 0));
  const midnight = date.setHours(0, 0, 0, 0);
  const latest = Math.min(NOW, date.setHours(16, 25));
  return latest - (i % 3) * Math.min(47 * MIN, Math.floor((latest - midnight) / 3));
}

const TEXT = 25;
const NUMERIC = 1700;
const DATE = 1082;
const INT = 20;

export function table(fields: [string, number][], rows: (string | null)[][]): Result {
  return {
    fields: fields.map(([name, typeOid]) => ({ name, typeOid })),
    rows,
    truncated: false,
    rowCount: rows.length,
  };
}

// 18 duplicated invoice numbers and one triplicate: 39 rows, wide enough to exercise the grid.
function duplicates() {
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
  return names.flatMap((n, i) => {
    const copies = i === 7 ? 3 : 2;
    return Array.from({ length: copies }, (_, k) => [
      `INV-2610-${String(1040 + i * 7).padStart(4, "0")}`,
      String(10220 + i * 31),
      `${n}@example.com`,
      (180 + ((i * 137) % 1900)).toFixed(2),
      `2026-10-${String(1 + ((i * 3) % 14)).padStart(2, "0")} ${String(8 + ((i + k) % 9)).padStart(2, "0")}:14:22+00`,
      String(copies),
    ]);
  });
}

export function result(sql: string): Result {
  if (sql === pay) {
    const values: Record<string, string> = { salary: "42000", company_name: "Example Co." };
    return table(
      payColumns.map((column) => [column, column === "salary" ? NUMERIC : TEXT]),
      [payColumns.map((column) => values[column] ?? null)],
    );
  }
  if (sql === SQL.check)
    return table(
      [
        ["id", INT],
        ["invoice_number", TEXT],
        ["amount_eur", NUMERIC],
        ["billing_email", TEXT],
      ],
      [
        ["410", "INV-1042", "89.00", "piper@example.com"],
        ["411", "INV-1042", "89.00", "piper@example.com"],
        ["517", "INV-1081", "149.00", "jules@example.com"],
        ["518", "INV-1081", "149.00", "jules@example.com"],
      ],
    );
  if (sql === SQL.void)
    return {
      ...table(
        [
          ["id", INT],
          ["status", TEXT],
        ],
        [
          ["411", "void"],
          ["518", "void"],
        ],
      ),
      affectedRows: 2,
    };
  const receipt = receipts.find(([query]) => query.sql === sql);
  if (receipt) {
    const count = receipt[2] ?? 0;
    return {
      ...table(
        [
          ["id", 23],
          ["price", NUMERIC],
        ],
        Array.from({ length: Math.min(10000, count) }, (_, i) => [String(101 + i), "12.00"]),
      ),
      rowCount: receipt[2],
      affectedRows: receipt[1] ?? undefined,
      truncated: count > 10000,
    };
  }
  if (sql === "SELECT 1, 2 AS total, 3")
    return table(
      [
        ["?column?", INT],
        ["total", INT],
        ["?column?", INT],
      ],
      [["1", "2", "3"]],
    );
  if (sql === SQL.dup)
    return table(
      [
        ["invoice_number", TEXT],
        ["customer_id", INT],
        ["customer_email", TEXT],
        ["amount_eur", NUMERIC],
        ["issued_at", 1184],
        ["copies", INT],
      ],
      duplicates(),
    );
  if (sql === SQL.active)
    return table(
      [
        ["week", DATE],
        ["active_customers", INT],
      ],
      Array.from({ length: 11 }, (_, w) => [
        new Date(Date.UTC(2026, 7, 3 + w * 7)).toISOString().slice(0, 10),
        String(1180 + ((w * 97) % 260)),
      ]),
    );
  if (sql === SQL.status)
    return table(
      [
        ["status", TEXT],
        ["invoices", INT],
      ],
      [
        ["paid", "18342"],
        ["open", "1207"],
        ["void", "64"],
      ],
    );
  return table(
    [
      ["plan", TEXT],
      ["revenue_eur", NUMERIC],
    ],
    [
      ["Business", "412880.00"],
      ["Team", "198240.50"],
      ["Starter", "40112.75"],
    ],
  );
}

// Descriptors as the service lists them (packages/service/src/{jev,gemini,kev}.ts).
const cloud = {
  location: "cloud",
  disclosure: "sql",
  credential: "apiKey",
  downloadBytes: null,
  state: "available",
} as const;

// What the host reports about the local files. A build without a published helper says unavailable.
const kevStates: Record<string, Partial<Model>> = {
  unavailable: { state: "unavailable", downloadBytes: null },
  memory: { state: "unavailable", memory: 24 },
  download: { state: "download" },
  progress: { state: "download", received: 5_329_398_712 },
  verifying: { state: "download", received: 9_641_294_288 },
  checking: { checking: true },
  failed: { state: "unavailable", failed: true },
  ready: {},
  // With cutoffs, as after the calibration: Use checks the model, and a failed start recovers.
  installed: { defaults: clouds.jev.defaults },
  stalled: { defaults: clouds.jev.defaults, failed: true },
};

const kevId = "kev-4b-139fdd94-1001bb4d-mlx-bf16-r1";

export function catalog(): Catalog {
  return {
    policy: clouds.policy,
    selected:
      scenario.stage === "saved"
        ? {
            model: scenario.model === "jev" ? clouds.jev.id : clouds.gemini.id,
            revision: "example",
            inUse: false,
            hasKey: true,
            thresholds: null,
            needsUpdate: true,
          }
        : scenario.view === "model"
          ? undefined
          : {
              model:
                scenario.kev === "stalled" || (scenario.judging && scenario.kev === "installed")
                  ? kevId
                  : clouds.jev.id,
              revision: "example",
              inUse: true,
              hasKey: scenario.kev !== "stalled",
              thresholds: null,
              needsUpdate: false,
            },
    available: [
      {
        ...cloud,
        ...clouds.jev,
      },
      {
        ...cloud,
        ...clouds.gemini,
        recommended: true,
      },
      {
        id: kevId,
        name: "Kev-4B",
        provider: "Kev",
        location: "local",
        disclosure: "none",
        credential: null,
        downloadBytes: 9_641_294_288,
        state: "available",
        defaults: null,
        ...kevStates[scenario.kev],
      },
    ],
    saved: [],
  };
}

export const TABLES = [
  ...(scenario.longNames
    ? [
        {
          schema: "billing",
          table: "monthly_invoice_reconciliation_entries",
          columns: ["id", "invoice_id", "amount_eur", "paid_at"],
        },
      ]
    : []),
  {
    schema: "public",
    table: "customers",
    columns: [
      "id",
      "email",
      "phone",
      "name",
      "account_id",
      ...(flags ? ["salary", "company_name"] : []),
    ],
  },
  { schema: "public", table: "accounts", columns: ["id", "company_name", "contract_value"] },
  {
    schema: "public",
    table: "invoices",
    columns: [
      "id",
      "invoice_number",
      "customer_id",
      "amount_eur",
      ...(invoices ? ["billing_email"] : []),
      "status",
      "issued_at",
    ],
  },
  { schema: "public", table: "payments", columns: ["id", "invoice_id", "amount_eur", "paid_at"] },
  ...Array.from({ length: Math.max(0, scenario.tables - 4) }, (_, i) => ({
    schema: i < 148 ? "billing" : "archive",
    table: `${["accounts", "customers", "invoices", "payments"][i % 4]}_${2019 + Math.floor((i % 148) / 48)}_${String(1 + (Math.floor(i / 4) % 12)).padStart(2, "0")}`,
    columns: ["id", "account_id", "amount_eur"],
  })),
].slice(0, scenario.tables);

// Every answer a column can have, on a marked table and on an ordinary one.
const choices: Change[] = [
  { schema: "public", table: "accounts", property: "client_data", value: true },
  {
    schema: "public",
    table: "accounts",
    column: "company_name",
    property: "client_data",
    value: false,
    excluded: true,
  },
  {
    schema: "public",
    table: "accounts",
    column: "contract_value",
    property: "client_data",
    value: false,
  },
  { schema: "public", table: "customers", column: "email", property: "personal_data", value: true },
  {
    schema: "public",
    table: "customers",
    column: "account_id",
    property: "personal_data",
    value: false,
    excluded: true,
  },
];

export const tableMarks: Change[] =
  scenario.stage === "choices"
    ? choices
    : scenario.stage === "saved" || scenario.stage === "catalog-error"
      ? [
          { schema: "public", table: "accounts", property: "always_ask", value: true },
          {
            schema: "public",
            table: "customers",
            column: "email",
            property: "personal_data",
            value: true,
          },
        ]
      : flags
        ? [{ ...company, value: true }]
        : adjusted?.marks || adjusted?.mark
          ? (adjusted.marks ?? [adjusted.mark!])
          : scenario.tables > 4
            ? [
                { schema: "public", table: "customers", property: "personal_data", value: true },
                { schema: "public", table: "invoices", property: "always_ask", value: true },
                { schema: "public", table: "payments", property: "client_data", value: true },
                {
                  schema: "public",
                  table: "accounts",
                  column: "company_name",
                  property: "client_data",
                  value: true,
                },
              ]
            : [];

export function proposals([profile]: Profile[]): Proposal[] {
  if (!scenario.marks || !profile) return [];
  const target = { schema: "public", table: "customers" };
  if (scenario.marks === 2)
    return [
      {
        id: "proposal-2",
        profileId: profile.profileId,
        destinationRevision: profile.destinationRevision,
        revision: null,
        remember: true,
        changes: [
          flags
            ? { ...company, value: false, from: "yes" }
            : { ...target, column: "email", property: "personal_data", value: true, from: "ask" },
        ],
      },
    ];
  return [
    {
      id: "proposal-1",
      profileId: profile.profileId,
      destinationRevision: profile.destinationRevision,
      revision: null,
      agent: clients["codex-cli"],
      harness: "codex-cli",
      reason: "`email` and `phone` identify a customer.",
      changes:
        scenario.marks === 3
          ? [
              { ...target, property: "always_ask", value: true, from: "ask" },
              { ...target, column: "email", property: "personal_data", value: true, from: "ask" },
              { ...target, column: "name", property: "personal_data", value: true, from: "no" },
              {
                ...target,
                column: "account_id",
                property: "client_data",
                value: false,
                from: "yes",
              },
            ]
          : ["email", "phone"].map((column) => ({
              ...target,
              column,
              property: "personal_data" as const,
              value: true,
              from: "ask" as const,
            })),
    },
  ];
}
