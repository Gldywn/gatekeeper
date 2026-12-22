import { describe, expect, it } from "vitest";
import type { ActivityEntry, Card, HistItem } from "../types";
import { auditItem, emptyListHtml, paneEmptyHtml, queueRowHtml, recentRowHtml } from "./inbox";
import { AUTO_EVALUATING } from "./queue";

const T = new Date("2026-01-01T00:00:00Z").getTime();

const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
  id: "q_ab12",
  createdAt: T - 5000,
  decidedAt: T,
  sessionId: "s1",
  harness: "claude-code",
  project: "gatekeeper",
  sessionLabel: "audit review",
  sql: "SELECT 1",
  intent: "count users",
  state: "approved",
  reason: null,
  error: null,
  rowCount: null,
  affectedRows: null,
  ...over,
});

it("credits Auto mode only for a completed or failed run", () => {
  const approval = { source: "automatic" } as const;
  for (const state of ["approved", "failed"] as const)
    expect(auditItem(entry({ state, approval }), null).approval).toEqual(approval);
  for (const state of ["rejected", "expired", "cancelled"] as const)
    expect(auditItem(entry({ state, approval }), null).approval).toBeUndefined();
});

const card = (over: Partial<Card>): Card => ({
  id: "q_cd34",
  sql: "SELECT 1",
  intent: "count users",
  createdAt: T - 12_000,
  expiresAt: T + 90_000,
  leaseId: "lease-1",
  leaseExpiresAt: T + 90_000,
  sessionId: "s1",
  session: {
    sessionId: "s1",
    harness: "claude-code",
    harnessVersion: null,
    project: "gatekeeper",
    sessionLabel: "audit review",
  },
  state: "ready",
  ...over,
});

describe("auditItem", () => {
  it("keeps the counts of an approved read but holds no rows", () => {
    const item = auditItem(entry({ rowCount: 12 }), "app_db");
    expect(item.status).toBe("approved");
    expect(item.note).toBe("12 rows returned");
    expect(item.connection).toBe("app_db");
    expect(item.result).toEqual({ fields: [], rows: [], rowCount: 12, truncated: false });
  });

  it("keeps a zero count, so the detail says no rows came back", () => {
    expect(auditItem(entry({ rowCount: 0 }), null).result?.rowCount).toBe(0);
  });

  it("leads with what a write changed, even without a returned count", () => {
    const item = auditItem(entry({ affectedRows: 2 }), null);
    expect(item.note).toBe("2 rows changed");
    expect(item.result).toMatchObject({ rowCount: null, affectedRows: 2, rows: [] });
  });

  it("claims no result when the server recorded no count", () => {
    const item = auditItem(entry({}), null);
    expect(item.note).toBe("");
    expect(item.result).toBeUndefined();
  });

  it("reads a decline's author and typed words off the record, so both lists show it alike", () => {
    const said = "Narrow it. The query reads a table without a WHERE clause.";
    const typed = auditItem(
      entry({ state: "rejected", reason: said, declinedBy: "human", reasonTyped: true }),
      null,
    );
    expect(typed).toMatchObject({ declinedBy: "human", reason: said, sent: said });
    // Hints sent alone are what the agent received, never words the person typed.
    const hints = auditItem(entry({ state: "rejected", reason: said, declinedBy: "human" }), null);
    expect(hints.reason).toBeUndefined();
    expect(hints.sent).toBe(said);
    const load = auditItem(entry({ state: "rejected", reason: said, declinedBy: "load" }), null);
    expect(load).toMatchObject({ autoDenied: true, declinedBy: "load" });
    // A decline from before the author was recorded keeps its words as neutral text.
    const legacy = auditItem(entry({ state: "rejected", reason: said }), null);
    expect(legacy).toMatchObject({ sent: said });
    expect(legacy.declinedBy).toBeUndefined();
  });

  it("carries the reason, the error, or the cancellation as the row's fact", () => {
    expect(auditItem(entry({ state: "rejected", reason: " too wide " }), null)).toMatchObject({
      status: "rejected",
      note: "too wide",
    });
    expect(auditItem(entry({ state: "rejected" }), null).note).toBe("declined");
    expect(auditItem(entry({ state: "failed", error: "syntax error" }), null)).toMatchObject({
      status: "failed",
      note: "syntax error",
    });
    expect(auditItem(entry({ state: "cancelled" }), null)).toMatchObject({
      status: "expired",
      note: "cancelled by the agent",
      result: undefined,
    });
  });

  it("keeps the load check's flag whatever the outcome, and invents none", () => {
    expect(auditItem(entry({ heavy: true }), null).heavy).toBe(true);
    expect(auditItem(entry({ state: "rejected", heavy: true }), null).heavy).toBe(true);
    expect("heavy" in auditItem(entry({}), null)).toBe(false);
  });

  it("puts the gauge after the class icon on a heavy write that ran", () => {
    const html = recentRowHtml(
      {
        id: "q_ef56",
        status: "approved",
        note: "",
        sql: "UPDATE public.invoices SET total = 0",
        resolvedAt: T,
        connection: null,
        session: null,
        heavy: true,
      },
      false,
    );
    expect(html).toMatch(
      /<span class="ix-top"><span class="ix-risk write"[^>]*>.*?<\/span><\/span><span class="ix-risk heavy"/,
    );
  });

  it("dates an undecided entry by its creation", () => {
    expect(auditItem(entry({ state: "expired", decidedAt: null }), null).resolvedAt).toBe(T - 5000);
  });
});

describe("queueRowHtml", () => {
  it("shows a ready proposal's lease, amber once it runs low", () => {
    expect(queueRowHtml(card({}), "read", false, T)).toContain(
      '<span class="ix-side" data-lease>1:30</span>',
    );
    expect(queueRowHtml(card({ expiresAt: T + 30_000 }), "read", false, T)).toContain(
      '<span class="ix-side low" data-lease>0:30</span>',
    );
  });

  it("marks a held proposal with the dot, cyan and spoken while the evaluator works", () => {
    expect(queueRowHtml(card({}), "read", false, T)).toContain('class="ix-dot"');
    const evaluating = queueRowHtml(
      card({ autoStatus: AUTO_EVALUATING, autoModel: "jev-1.13.0" }),
      "read",
      false,
      T,
    );
    expect(evaluating).toContain('<span class="ix-dot eval" aria-hidden="true"></span>');
    // The decorative dot is hidden; the sentence is not.
    expect(evaluating).toContain(
      '<span class="sr-only">Auto mode is evaluating this read with jev-1.13.0.</span>',
    );
  });

  it("shows a running query's clock and a busy card's state", () => {
    const running = queueRowHtml(
      card({ state: "executing", run: { startedAt: T - 7000, limitMs: 0, ended: false } }),
      "read",
      true,
      T,
    );
    expect(running).toContain('<span class="ix-side run" data-run="q_cd34">0:07</span>');
    expect(running).toContain('class="spin"');
    expect(running).toContain('aria-current="true"');
    expect(queueRowHtml(card({ state: "posting" }), "read", false, T)).toContain(
      '<span class="ix-side busy">Returning rows</span>',
    );
  });

  it("names a write and falls back to the id without an intent", () => {
    const html = queueRowHtml(card({ intent: undefined }), "write", false, T);
    expect(html).toContain('<span class="ix-risk write" title="Write">');
    expect(html).toContain(
      '<span class="sr-only">Write</span></span><span class="ix-side" data-lease>',
    );
    expect(html).not.toContain("&middot;");
    expect(html).toContain('<span class="ix-title">q_cd34</span>');
  });
});

describe("recentRowHtml", () => {
  const item: HistItem = {
    id: "q_ef56",
    status: "rejected",
    note: "",
    sql: "DELETE FROM users WHERE id = 1",
    resolvedAt: T,
    connection: "app_db",
  };

  it("tells a decline by the load check from yours by its glyph, the fact staying Declined", () => {
    const auto = recentRowHtml(
      { ...item, note: "heavy query, auto-denied", autoDenied: true },
      false,
    );
    expect(auto).toContain(
      '<span class="hstate rejected" title="Declined by the load check" aria-label="Declined by the load check"><svg',
    );
    expect(auto).toContain('<path d="m12 14 4-4"/>');
    expect(auto).toContain('<span class="ix-fact">Declined</span>');
    const yours = recentRowHtml(item, false);
    expect(yours).not.toContain("Declined by the load check");
    expect(yours).not.toContain('<path d="m12 14 4-4"/>');
  });

  it("opens the local history, titled by the SQL when there is no intent", () => {
    const html = recentRowHtml(item, false);
    expect(html).toContain('data-row="q_ef56" data-select="hist" aria-current="false"');
    expect(html).toContain(
      '<span class="ix-title"><bdi dir="ltr">DELETE FROM users WHERE id = 1</bdi></span>',
    );
    expect(html).toContain(`data-age="${T}"`);
    expect(html).not.toContain("ix-note");
  });

  it("reads two by two: who asked and one fact, with the flags kept from the decision", () => {
    const html = recentRowHtml(
      {
        ...item,
        status: "approved",
        session: { sessionId: "s1", harness: "codex", harnessVersion: null, project: "billing" },
        result: { fields: [], rows: [], rowCount: 0, affectedRows: 2, truncated: false },
        sensitivity: { pii: true, value: false, client: true },
      },
      false,
      "postgresql",
    );
    expect(html).toContain('<span class="ix-who">billing</span>');
    expect(html).toContain('<span class="ix-fact">2 affected</span>');
    expect(html).toContain('<span class="act-flag pii">PII</span>');
    expect(html).toContain('<span class="act-flag client">Client</span>');
    expect(html).toContain('<span class="ix-risk destructive" title="Destructive">');
    expect(recentRowHtml({ ...item, sql: "SELECT id FROM users" }, false)).not.toContain("ix-risk");
    expect(
      recentRowHtml(
        {
          ...item,
          note: "result not delivered",
          outcome: "result not delivered",
          status: "failed",
        },
        false,
      ),
    ).toContain('<span class="ix-fact">Unconfirmed</span>');
    expect(
      recentRowHtml({ ...item, note: "cancelled by the agent", status: "expired" }, false),
    ).toContain('<span class="ix-fact">Cancelled</span>');
    // The same words as an execution error are a failure, and DDL's zero is no count.
    expect(
      recentRowHtml({ ...item, note: "result not delivered", status: "failed" }, false),
    ).toContain('<span class="ix-fact">Failed</span>');
    const ddl = {
      ...item,
      status: "approved" as const,
      sql: "DROP TABLE tmp_imports",
      result: { fields: [], rows: [], rowCount: 0, affectedRows: 0, truncated: false },
    };
    expect(recentRowHtml(ddl, false)).toContain('<span class="ix-fact">Completed</span>');
  });

  it("marks an automatic approval with the Auto glyph instead of the check", () => {
    const html = recentRowHtml(
      { ...item, status: "approved", approval: { source: "automatic" } },
      false,
    );
    expect(html).toContain('title="Approved automatically"');
  });
});

describe("empty states", () => {
  const ctx = { agents: 0, active: false, auditEmpty: false, connection: "shop<db>" };

  it("puts one composition in an empty list, naming the connection as the header does", () => {
    const queue = emptyListHtml("queue", "shop<db>");
    expect(queue).toContain("<b>Queue is empty</b>");
    expect(queue).not.toContain("ix-group");
    // Over Recently resolved, Pending approval keeps its head over the smaller composition.
    expect(emptyListHtml("pending", "")).toContain('<div class="em-hive-wrap compact">');
    expect(emptyListHtml("pending", "")).toContain("<b>Queue is empty</b>");
    expect(emptyListHtml("audit", "shop<db>")).toContain(
      'Every decision on<span class="word-gap"> </span><span class="mention-unit">',
    );
    expect(emptyListHtml("audit", "shop<db>")).toContain(
      'shop&lt;db&gt;</span></span><span class="word-gap"> </span>is kept here.',
    );
    expect(emptyListHtml("audit", "")).toContain("Every decision on this connection is kept here.");
  });

  it("walks through a first proposal while no agent is there, then waits with who is", () => {
    const none = paneEmptyHtml(0, "queue", ctx);
    expect(none).toContain('<div class="em-steps-title">Nothing to review yet</div>');
    expect(none).toContain(
      'shop&lt;db&gt;</span></span><span class="word-gap"> </span>and the result goes back to the agent.',
    );
    expect(none).toContain("No agent connected</span>");
    expect(paneEmptyHtml(0, "queue", { ...ctx, agents: 1 })).toContain("1 agent connected");
    const two = paneEmptyHtml(0, "queue", { ...ctx, agents: 2 });
    expect(two).toContain("Waiting for a query proposal</span>");
    expect(two).toContain("2 agents connected");
    // The dot is green only while one of them is active, as on the agents strip.
    expect(two).toContain('<span class="em-agents on"><span class="em-dot"></span>');
    expect(paneEmptyHtml(0, "queue", { ...ctx, agents: 2, active: true })).toContain(
      'class="em-agents on active"',
    );
    expect(paneEmptyHtml(1, "queue", ctx)).toContain("1 proposal waits for you");
  });

  it("says what the Audit Trail keeps only while it holds nothing", () => {
    expect(paneEmptyHtml(0, "audit", { ...ctx, auditEmpty: true })).toContain(
      "What the Audit Trail keeps for",
    );
    expect(paneEmptyHtml(0, "audit", ctx)).toContain("Select an entry");
  });
});

describe("row marks", () => {
  const base: HistItem = {
    id: "q_m",
    status: "approved",
    note: "",
    sql: "DELETE FROM users WHERE id = 1",
    resolvedAt: 1,
    connection: "app_db",
    sensitivity: { pii: true, value: false, client: false },
  };

  it("marks the class and the sensitive data only where the query ran", () => {
    const ran = recentRowHtml(base, false);
    expect(ran).toContain('class="ix-risk destructive"');
    expect(ran).toContain('<span class="act-flag pii">PII</span>');
    for (const status of ["rejected", "expired", "failed"] as const) {
      const row = recentRowHtml({ ...base, status }, false);
      expect(row).not.toContain("ix-risk");
      expect(row).not.toContain("act-flag pii");
    }
    // Unconfirmed may have run: it keeps them.
    const unsure = recentRowHtml(
      { ...base, status: "failed", note: "result not delivered", outcome: "result not delivered" },
      false,
    );
    expect(unsure).toContain('class="ix-risk destructive"');
    expect(unsure).toContain('<span class="act-flag pii">PII</span>');
  });
});
