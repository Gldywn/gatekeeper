import { describe, expect, it } from "vitest";
import type { ActivityEntry, Card, HistItem } from "../types";
import {
  auditItem,
  emptyListHtml,
  paneEmptyHtml,
  queueRowHtml,
  recentRowHtml,
  rowFact,
  sessionHtml,
} from "./inbox";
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
  verdict: "read",
  reason: null,
  error: null,
  rowCount: null,
  affectedRows: null,
  ...over,
});

const card = (over: Partial<Card>): Card => ({
  id: "q_cd34",
  sql: "SELECT 1",
  intent: "count users",
  createdAt: T - 12_000,
  expiresAt: T + 90_000,
  sessionId: "s1",
  session: {
    sessionId: "s1",
    harness: "claude-code",
    project: "gatekeeper",
    sessionLabel: "audit review",
  },
  ...over,
});

describe("auditItem", () => {
  it("keeps the counts of an approved read but holds no rows", () => {
    const connection = { name: "app_db" };
    const item = auditItem(entry({ rowCount: 12 }), connection);
    expect(item.status).toBe("approved");
    expect(item.connection).toBe(connection);
    expect(item.result).toEqual({ fields: [], rows: [], rowCount: 12, truncated: false });
  });

  it("keeps a zero count, so the detail says no rows came back", () => {
    expect(auditItem(entry({ rowCount: 0 }), null).result?.rowCount).toBe(0);
  });

  it("keeps what a write changed, even without a returned count", () => {
    const item = auditItem(entry({ affectedRows: 2 }), null);
    expect(item.result).toMatchObject({ rowCount: null, affectedRows: 2, rows: [] });
  });

  it("claims no result when the server recorded no count", () => {
    const item = auditItem(entry({}), null);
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
    // The service's own refusal keeps its words as neutral text.
    const legacy = auditItem(entry({ state: "rejected", reason: said }), null);
    expect(legacy).toMatchObject({ sent: said });
    expect(legacy.declinedBy).toBeUndefined();
  });

  it("carries the reason, the error, or the cancellation as the row's fact", () => {
    expect(auditItem(entry({ state: "rejected", reason: " too wide " }), null)).toMatchObject({
      status: "rejected",
      sent: "too wide",
    });
    expect(auditItem(entry({ state: "rejected" }), null).sent).toBeUndefined();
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
        verdict: "write",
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
  it("keeps a session number outside the shrinking name and announces it separately", () => {
    const literal = queueRowHtml(
      card({ session: entry({ sessionLabel: "Review #1" }) }),
      "read",
      false,
      T,
    );
    const numbered = queueRowHtml(
      card({ session: { ...entry({ sessionLabel: "Review" }), sessionNumber: 1 } }),
      "read",
      false,
      T,
    );
    expect(literal).not.toContain("session-number");
    expect(numbered).toContain(
      'title="Review #1"><span class="session-text">Review</span><span class="session-number" role="img" aria-label="Session 1"> #1</span>',
    );
    expect(literal).not.toContain('aria-label="Session 1"');
  });

  it("puts the agent and full session ID in the approval name's tooltip only", () => {
    const session = entry({
      sessionId: 'sess_long_"<id>\u200b_1234',
      project: 'Other "2"',
      sessionLabel: "Check <b>\u202e",
      sessionNumber: 2,
    });
    const html = sessionHtml(session, session.sessionId, "approval");
    expect(html).toContain(
      'title="Check &lt;b&gt;[U+202E] #2 · Other &quot;2&quot; · sess_long_&quot;&lt;id&gt;[U+200B]_1234"',
    );
    expect(html).not.toMatch(/[\u200b\u202e]|<id>/);
    expect(sessionHtml(session, session.sessionId, "pd-name")).not.toContain("sess_long");
    expect(sessionHtml({ ...session, sessionLabel: null }, "s", "approval")).toContain(
      'title="Other &quot;2&quot; #2 · sess_long_',
    );
  });

  it("uses the registered name instead of the icon's vendor title", () => {
    const html = queueRowHtml(
      card({ session: entry({ project: "Claude Code 2" }) }),
      "read",
      false,
      T,
    );
    expect(html).toContain('aria-label="Claude Code 2" title="Claude Code 2"');
    expect(html).not.toContain("<title>");
  });

  it("shows the same safe session label before and after a decision", () => {
    const session = entry({
      project: 'Other "2"',
      harness: "other",
      sessionLabel: '  fix <draft>\u202e & "retry"  ',
    });
    for (const html of [
      queueRowHtml(card({ session }), "read", false, T),
      recentRowHtml(auditItem(session, null), false),
    ]) {
      expect(html).toContain(
        'role="img" aria-label="Other &quot;2&quot;" title="Other &quot;2&quot;"',
      );
      const name = "fix &lt;draft&gt;[U+202E] &amp; &quot;retry&quot;";
      expect(html).toContain(`class="ix-who" title="${name}">${name}</span>`);
      expect(html).not.toContain("\u202e");
    }
  });

  it("shows a ready proposal's lease, amber once it runs low", () => {
    expect(queueRowHtml(card({}), "read", false, T)).toContain('<span class="ix-side">1:30</span>');
    expect(queueRowHtml(card({ expiresAt: T + 30_000 }), "read", false, T)).toContain(
      '<span class="ix-side low">0:30</span>',
    );
  });

  it("marks a held proposal with the dot, cyan and spoken while the evaluator works", () => {
    expect(queueRowHtml(card({}), "read", false, T)).toContain('class="ix-dot"');
    const evaluating = queueRowHtml(
      card({ autoStatus: AUTO_EVALUATING, autoModel: "jev-1.16.0" }),
      "read",
      false,
      T,
    );
    expect(evaluating).toContain('<span class="ix-dot eval" aria-hidden="true"></span>');
    // The decorative dot is hidden; the sentence is not.
    expect(evaluating).toContain(
      '<span class="sr-only">Auto mode is evaluating this read with jev-1.16.0.</span>',
    );
  });

  it("shows a running query's clock", () => {
    const running = queueRowHtml(
      card({ run: { startedAt: T - 7000, limitMs: 0 } }),
      "read",
      true,
      T,
    );
    expect(running).toContain('<span class="ix-side run" data-run="q_cd34">0:07</span>');
    expect(running).toContain('class="spin"');
    expect(running).toContain('aria-current="true"');
  });

  it("names a write and falls back to the id without an intent", () => {
    const html = queueRowHtml(card({ intent: undefined }), "write", false, T);
    expect(html).toContain('<span class="ix-risk write" title="Write">');
    expect(html).toContain('<span class="sr-only">Write</span></span><span class="ix-side">');
    expect(html).not.toContain("&middot;");
    expect(html).toContain('<span class="ix-title">q_cd34</span>');
  });
});

describe("recentRowHtml", () => {
  const item: HistItem = {
    verdict: "destructive",
    id: "q_ef56",
    status: "rejected",
    note: "",
    sql: "DELETE FROM users WHERE id = 1",
    resolvedAt: T,
    connection: { name: "app_db" },
  };

  it("opens the local history, titled by the SQL when there is no intent", () => {
    const html = recentRowHtml(item, false);
    expect(html).toContain('data-row="q_ef56" aria-current="false"');
    expect(html).toContain(
      '<span class="ix-title"><bdi dir="ltr">DELETE FROM users WHERE id = 1</bdi></span>',
    );
    expect(html).toContain(`data-age="${T}"`);
    expect(html).not.toContain("ix-note");
  });

  it("never counts a partial result as the total or reports zero for an uncounted change", () => {
    const read = { ...item, status: "approved", verdict: "read" } as const;
    const result = { fields: [], rows: [], rowCount: null, truncated: true };
    expect(rowFact({ ...read, result })).toBe("Completed");
    const prefix = { ...result, rows: [{ id: 1 }] };
    expect(rowFact({ ...read, result: prefix })).toBe("Completed");
    expect(rowFact({ ...read, result: { ...prefix, rowCount: 20 } })).toBe("20 rows");
    expect(rowFact({ ...read, verdict: "write", result: { ...result, rowCount: 0 } })).toBe(
      "Completed",
    );
  });

  it("reads two by two: who asked and one fact, with the flags kept from the decision", () => {
    const html = recentRowHtml(
      {
        ...item,
        status: "approved",
        session: { sessionId: "s1", harness: "codex", project: "billing", sessionLabel: null },
        result: { fields: [], rows: [], rowCount: 0, affectedRows: 2, truncated: false },
        sensitivity: { pii: true, value: false, client: true },
      },
      false,
      "postgresql",
    );
    expect(html).toContain('<span class="ix-who" title="billing">billing</span>');
    expect(html).toContain('<span class="ix-fact">2 affected</span>');
    expect(html).toContain('aria-label="Personal data"');
    expect(html).toContain('aria-label="Company data"');
    expect(html).toContain('<span class="ix-risk destructive" title="Destructive">');
    expect(recentRowHtml({ ...item, verdict: "read", status: "approved" }, false)).not.toContain(
      "ix-risk",
    );
    expect(
      recentRowHtml(
        {
          ...item,
          note: "execution_unknown",
          status: "failed",
        },
        false,
      ),
    ).toContain('<span class="ix-fact">Unconfirmed</span>');
    expect(
      recentRowHtml({ ...item, note: "cancelled by the agent", status: "expired" }, false),
    ).toContain('<span class="ix-fact">Cancelled</span>');
    // Any other words are an execution error, and DDL has no count.
    expect(
      recentRowHtml({ ...item, note: "result not delivered", status: "failed" }, false),
    ).toContain('<span class="ix-fact">Failed</span>');
    const ddl = {
      ...item,
      status: "approved" as const,
      sql: "DROP TABLE tmp_imports",
      result: { fields: [], rows: [], rowCount: 0, truncated: false },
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
  const shop = { name: "shop<db>" };
  const draw = (icon: string) => `<i>${icon.length > 0}</i>`;
  const ctx = { auditEmpty: false, connection: shop, illustration: "<i></i>" };

  it("puts one composition in an empty list, naming the connection as the header does", () => {
    const queue = emptyListHtml("queue", draw);
    expect(queue).toContain("<b>Queue is empty</b>");
    expect(queue).not.toContain("ix-group");
    // Over Recently resolved, Pending approval keeps its head over the smaller composition.
    expect(emptyListHtml("pending", draw)).toContain('<div class="em-hive-wrap compact">');
    expect(emptyListHtml("pending", draw)).toContain("<b>Queue is empty</b>");
    expect(emptyListHtml("audit", draw, shop)).toContain(
      'Every decision on <span class="mention-unit">',
    );
    expect(emptyListHtml("audit", draw, shop)).toContain(
      "shop&lt;db&gt;</span></span> is kept here.",
    );
  });

  it("counts what waits for the person", () => {
    expect(paneEmptyHtml(1, "queue", ctx)).toContain("1 proposal waits for you");
    expect(paneEmptyHtml(2, "queue", ctx)).toContain("2 proposals wait for you");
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
    verdict: "destructive",
    id: "q_m",
    status: "approved",
    note: "",
    sql: "DELETE FROM users WHERE id = 1",
    resolvedAt: 1,
    connection: { name: "app_db" },
    sensitivity: { pii: true, value: false, client: false },
  };

  it("marks the class and the sensitive data only where the query ran", () => {
    const ran = recentRowHtml(base, false);
    expect(ran).toContain('class="ix-risk destructive"');
    expect(ran).toContain('aria-label="Personal data"');
    for (const status of ["rejected", "expired", "failed"] as const) {
      const row = recentRowHtml({ ...base, status }, false);
      expect(row).not.toContain("ix-risk");
      expect(row).not.toContain("act-flags");
    }
    // Unconfirmed may have run: it keeps them.
    const unsure = recentRowHtml({ ...base, status: "failed", note: "execution_unknown" }, false);
    expect(unsure).toContain('class="ix-risk destructive"');
    expect(unsure).toContain('aria-label="Personal data"');
  });
});
