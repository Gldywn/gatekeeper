// TZ is pinned before the module's Date rendering so the status line's toLocaleString() is
// byte-stable on any machine (dev or CI).
process.env.TZ = "UTC";

import { describe, expect, it } from "vitest";
import type { HistResult } from "../result";
import type { HistItem } from "../types";
import { CANCELLED_NOTE, detailHtml, resultsDialogHtml } from "./detail";

const result: HistResult = {
  fields: [{ name: "email" }, { name: "company_name" }],
  rows: [
    { email: "jane@acme.io", company_name: "Acme" },
    { email: "john@globex.io", company_name: "Globex" },
  ],
  rowCount: 2,
  truncated: false,
};

const item: HistItem = {
  id: "q_ab12",
  status: "approved",
  note: "2 rows returned",
  sql: "SELECT email, company_name FROM audit.users",
  resolvedAt: new Date("2026-01-01T09:30:00Z").getTime(),
  connection: "prod-analytics",
  session: {
    sessionId: "s1",
    harness: "claude-code",
    harnessVersion: null,
    project: "gatekeeper",
    sessionLabel: "audit review",
  },
  intent: "list account contacts",
  approval: { source: "human" },
  result,
};

const pg = "postgresql";
const fact = (html: string) => html.match(/<p class="dt-fact">(.*?)<\/p>/)?.[1] ?? null;
const text = (html: string) => html.replace(/<[^>]+>/g, "");
// What Copy SQL puts on the clipboard: the attribute unescaped, read as JSON.
const copied = (html: string) =>
  JSON.parse(
    (/data-copy-sql="([^"]*)"/.exec(html)?.[1] ?? "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&"),
  );

describe("render/detail", () => {
  it("shows a committed change and the returned rows independently in either view", () => {
    for (const source of ["audit", "hist"] as const) {
      for (const [affectedRows, rowCount] of [
        [2, 0],
        [0, 0],
        [2, 2],
      ]) {
        const changed = {
          ...item,
          verdict: "write" as const,
          sql: `UPDATE invoices SET active = false${rowCount ? " RETURNING id" : ""}`,
          result: { ...result, rows: rowCount ? result.rows : [], rowCount, affectedRows },
        };
        expect(text(fact(detailHtml(changed, source, pg)) ?? "")).toBe(
          `UPDATE on invoices completed, affecting ${affectedRows} rows and returning ${rowCount} rows.`,
        );
      }
      const index = detailHtml(
        {
          ...item,
          sql: "CREATE INDEX offers_end ON offers(ends_at)",
          verdict: "destructive",
          result: { ...result, rows: [], rowCount: 0 },
        },
        source,
        pg,
      );
      expect(text(fact(index) ?? "")).toBe("CREATE INDEX completed.");
      const messages = {
        unknown: "Check the database before trying again.",
        missing: "These rows are not available.",
        sentCount: 2,
      };
      const cut = detailHtml(
        {
          ...item,
          verdict: "write",
          sql: "UPDATE invoices SET paid=true RETURNING id",
          result: { ...result, affectedRows: 9, rowCount: 9, truncated: true },
        },
        source,
        pg,
        false,
        false,
        messages,
      );
      expect(cut).toContain("Only the first 2 rows were sent to the agent.");
      expect(cut.indexOf("Only the first")).toBeLessThan(cut.indexOf("detail-grid"));
      const uncertain = detailHtml(
        {
          ...item,
          verdict: "write",
          status: "failed",
          note: "execution_unknown",
          result: undefined,
        },
        source,
        pg,
        true,
        false,
        messages,
      );
      expect(uncertain).toContain("Execution outcome unknown");
      expect(uncertain).toContain(messages.unknown);
      expect(uncertain).not.toMatch(/retry|data-flyout-fmt/i);
    }
  });
  it("leads with the outcome and who decided, then the receipt, the rows and the request", () => {
    const html = detailHtml(item, "hist", pg);
    expect(html).toContain('<div class="dt-status ok"><span class="dt-st">');
    expect(html).toContain("Completed</span>");
    expect(html).toContain(
      '<div class="dt-sub">Approved by you &middot; Resolved Jan 1, 09:30 AM</div>',
    );
    expect(text(fact(html) ?? "")).toBe("SELECT on audit.users completed, returning 2 rows.");
    // The held rows: Copy and Export left, the pager and its position right, no footer.
    expect(html).toContain(
      '<div class="res" id="detail-grid"><div class="res-bar"><span class="res-tools">',
    );
    expect(html).toContain(
      '<span class="res-count" data-grid-count></span><span class="res-pager" data-grid-pager></span>',
    );
    expect(html).toContain(
      'data-flyout-action="copy" data-flyout-key="result" data-flyout-fmt="md"',
    );
    expect(html).not.toContain("grid-foot");
    // Then what was asked, folded under one line that names it, as the pending card showed it.
    expect(html.indexOf("data-request-toggle")).toBeGreaterThan(html.indexOf("detail-grid"));
    expect(html).toContain('aria-expanded="false" aria-controls="detail-rq"');
    expect(html).toContain(
      '<span class="rq-label">Show request</span><span class="rq-intent">List account contacts</span>',
    );
    expect(html).toContain('<div class="rq-body" id="detail-rq" hidden>');
    expect(detailHtml(item, "hist", pg, true)).toContain(
      '<span class="rq-label">Hide request</span>',
    );
    expect(html).toContain(
      '<span class="pd-name">gatekeeper</span><span class="pd-task" title="Audit review">Audit review</span>',
    );
    expect(html).toContain('<span class="intent">List account contacts</span>');
    expect(html).toContain('<div class="meta">q_ab12 &middot; s1 &middot; on prod-analytics</div>');
    expect(html).toContain('<th scope="row" class="nm">audit.users</th><td class="mk on read">');
    expect(html).toContain('<code class="sql-body" dir="ltr" id="detail-sqlbody">');
  });

  it("says how many rows the agent was sent when the kept result was cut", () => {
    const html = detailHtml(
      { ...item, result: { ...result, rowCount: 12_400, truncated: true } },
      "audit",
      pg,
    );
    expect(html).toContain(
      "Only the first 2 rows were sent to the agent to avoid context pollution.",
    );
    expect(detailHtml(item, "hist", pg)).not.toContain("Only the first");
  });

  it("says the total is unknown when the host cut the result, rows or none", () => {
    const cut = { ...item, result: { ...result, rowCount: null, truncated: true } };
    const html = detailHtml(cut, "hist", pg);
    expect(text(fact(html) ?? "")).toBe("SELECT on audit.users completed.");
    expect(html).toContain("detail-grid");
    expect(html).toContain(
      "Only the first 2 rows were sent to the agent. The total is unknown.</p>",
    );
    const none = detailHtml({ ...cut, result: { ...cut.result, rows: [] } }, "hist", pg);
    expect(none).toContain("No rows were sent to the agent. The total is unknown.</p>");
    expect(none).not.toContain("not available");
    expect(none).not.toContain("detail-grid");
  });

  // As the list holds it, a cut result has no rows and no cut flag: it claims nothing about what
  // was sent while the kept copy loads, and says the rows are unavailable if none can be read.
  it("never says no rows were sent for a cut result listed without its rows", () => {
    const rowless = {
      ...item,
      kept: true,
      result: { fields: [], rows: [], rowCount: null, truncated: false },
    };
    const loading = detailHtml(rowless, "hist", pg, false, true);
    expect(loading).not.toContain("were sent to the agent");
    const missing = detailHtml(rowless, "hist", pg);
    expect(missing).not.toContain("were sent to the agent");
    expect(missing).toContain("These rows are not available.");
  });

  it("says no rows were sent when the core's cap also dropped a cut result's columns", () => {
    const shed = { ...item, result: { fields: [], rows: [], rowCount: null, truncated: true } };
    expect(detailHtml(shed, "hist", pg)).toContain(
      "No rows were sent to the agent. The total is unknown.</p>",
    );
  });

  it("marks a hidden character in the table its receipt names", () => {
    const html = detailHtml({ ...item, sql: 'SELECT id FROM "us\u00a0ers"' }, "hist", pg);
    expect(text(fact(html) ?? "")).toBe("SELECT on us[U+00A0]ers completed, returning 2 rows.");
  });

  it("says 0 rows for an empty read, and no grid", () => {
    const html = detailHtml({ ...item, result: { ...result, rows: [], rowCount: 0 } }, "hist", pg);
    expect(text(fact(html) ?? "")).toBe("SELECT on audit.users completed, returning 0 rows.");
    expect(html).not.toContain("detail-grid");
    expect(html).not.toContain("data-result-zoom");
  });

  it("offers to enlarge held rows only, from the result bar's tools", () => {
    const html = detailHtml(item, "hist", pg);
    const zoom = html.indexOf(
      '<button class="flyout res-zoom" type="button" data-result-zoom aria-label="Enlarge the results" title="Enlarge">',
    );
    expect(zoom).toBeGreaterThan(html.indexOf('data-flyout-fmt="json"'));
    expect(zoom).toBeLessThan(html.indexOf('<span class="res-pg">'));
    const shed = { ...item, result: { ...result, rows: [], truncated: true } };
    expect(detailHtml(shed, "hist", pg)).not.toContain("data-result-zoom");
  });

  it("names the enlarged rows as the fold does, with the Queue's count only while one waits", () => {
    const html = resultsDialogHtml(item, 0, "postgresql");
    expect(html).toContain(
      '<div class="detail-card results-card" role="dialog" aria-modal="true" aria-labelledby="resultsTitle">',
    );
    expect(html).toContain(
      '<span class="panel-title" id="resultsTitle">List account contacts</span>',
    );
    expect(html).toContain('data-results-queue hidden>Queue<span class="n">0</span>');
    expect(html).toContain('data-results-close aria-label="Close" title="Close"');
    expect(resultsDialogHtml(item, 2, "postgresql")).toContain(
      'data-results-queue>Queue<span class="n">2</span>',
    );
    const unnamed = resultsDialogHtml(
      { ...item, intent: undefined, sql: "SELECT <b> FROM t" },
      0,
      "postgresql",
    );
    expect(unnamed).toContain(
      'id="resultsTitle"><bdi dir="ltr">SELECT &lt;b&gt; FROM t</bdi></span>',
    );
  });

  it("keeps the count of rows it cannot show, and says only that they are not available", () => {
    const html = detailHtml(
      { ...item, result: { ...result, rows: [], rowCount: 42 } },
      "audit",
      pg,
    );
    expect(text(fact(html) ?? "")).toBe("SELECT on audit.users completed, returning 42 rows.");
    expect(html).toContain("Recorded Jan 1, 09:30 AM");
    expect(html).toContain('<p class="dt-fact dt-quiet">These rows are not available.</p>');
    expect(html).not.toContain("detail-grid");
    // A read whose count was never recorded is still owed its rows; a known zero and a write
    // with no returned rows are not.
    const unknown = { ...item, result: { ...result, rows: [], rowCount: null } };
    expect(detailHtml(unknown, "audit", pg)).toContain("These rows are not available.");
    expect(detailHtml({ ...item, result: undefined }, "audit", pg)).toContain("not available");
    const zero = { ...item, result: { ...result, rows: [], rowCount: 0 } };
    expect(detailHtml(zero, "audit", pg)).not.toContain("not available");
    const write = {
      ...item,
      sql: "UPDATE invoices SET status = 'void' WHERE id = 1",
      result: { fields: [], rows: [], rowCount: null, affectedRows: 2, truncated: false },
    };
    expect(detailHtml(write, "audit", pg)).not.toContain("not available");
  });

  it("opens kept rows in the grid's own frame, its tools inert until they arrive", () => {
    const html = detailHtml(
      { ...item, kept: true, result: { ...result, rows: [], rowCount: 42 } },
      "audit",
      pg,
      false,
      true,
    );
    expect(html).toContain('<div class="res loading" id="detail-grid" aria-busy="true">');
    expect(html).toContain('<span class="res-tools" inert>');
    expect(html).toContain('<div class="res-skel" role="status" aria-label="Loading rows">');
    expect(html).not.toContain("not available");
  });

  it("puts an execution error in the Message box, and a stop request on its own line", () => {
    const failed = detailHtml(
      { ...item, status: "failed", note: 'relation "customer" does not exist', result: undefined },
      "hist",
      pg,
    );
    expect(failed).toContain('<div class="dt-status fail">');
    expect(failed).toContain(">Failed</span>");
    expect(failed).toContain(
      '<div class="dt-msg err"><span class="q">Message</span>relation &quot;customer&quot; does not exist</div>',
    );
    const stopped = detailHtml(
      {
        ...item,
        status: "failed",
        note: "Stop requested by the operator after 42s. The query then ended with: canceling statement due to user request",
        result: undefined,
      },
      "hist",
      pg,
    );
    expect(stopped).toContain('<div class="dt-sub">Stop requested by you after 42s.</div>');
    expect(stopped).toContain(
      '<span class="q">Message</span>canceling statement due to user request</div>',
    );
    // Still Failed: a stop request is not proof the stop took effect.
    expect(stopped).toContain(">Failed</span>");
  });

  it("gives every decline a Message, and only one recorded as a person's reads as your words", () => {
    const declined = (patch: Partial<HistItem>) =>
      ({ ...item, status: "rejected", note: "declined", result: undefined, ...patch }) as HistItem;
    const typed = declined({ note: "use a bind param", reason: "use a bind param" });
    for (const source of ["hist", "audit"] as const) {
      const yours = detailHtml({ ...typed, declinedBy: "human" }, source, pg);
      expect(yours).toContain(">Declined</span>");
      expect(yours).toContain('<div class="dt-sub">Declined by you &middot; ');
      expect(yours).toContain(
        '<div class="dt-msg reason"><span class="q">Message</span>use a bind param</div>',
      );
    }
    expect(detailHtml(declined({ declinedBy: "human" }), "hist", pg)).toContain(
      '<div class="dt-msg"><span class="q">Message</span>You declined this proposal without giving a reason.</div>',
    );
    // Before the author was recorded a decline may be the gate's own: no author, no tint.
    const unmarked = detailHtml(typed, "hist", pg);
    expect(unmarked).toContain('<div class="dt-sub">Resolved Jan 1, 09:30 AM</div>');
    expect(unmarked).toContain(
      '<div class="dt-msg"><span class="q">Message</span>use a bind param</div>',
    );
    expect(detailHtml(declined({}), "audit", pg)).toContain("The proposal was declined.");
    // A typed "declined" is still a typed reason, told apart from a decline with none.
    const literal = detailHtml(declined({ reason: "declined", declinedBy: "human" }), "hist", pg);
    expect(literal).toContain(
      '<div class="dt-msg reason"><span class="q">Message</span>declined</div>',
    );
  });

  it("says a statement the gate refused to run was not run, in the gate's own words", () => {
    const html = detailHtml(
      {
        ...item,
        status: "rejected",
        note: "Write mode is required to approve this query.",
        reason: "Write mode is required to approve this query.",
        declinedBy: "gate",
        result: undefined,
      },
      "audit",
      pg,
    );
    expect(html).toContain('<div class="dt-status mut">');
    expect(html).toContain(">Not run</span>");
    expect(html).toContain('<div class="dt-sub">Recorded Jan 1, 09:30 AM</div>');
    expect(html).toContain(
      '<div class="dt-msg"><span class="q">Message</span>Write mode is required to approve this query.</div>',
    );
  });

  it("shows the text the agent received, and names the load check when it declined", () => {
    const hints = "The query reads a table without a WHERE clause.";
    const auto = detailHtml(
      {
        ...item,
        status: "rejected",
        note: "heavy query, auto-denied",
        result: undefined,
        sent: `Rejected automatically by the load check. ${hints}`,
        autoDenied: true,
      },
      "hist",
      pg,
    );
    expect(auto).toContain('<div class="dt-sub">Declined by the load check &middot; Resolved');
    expect(auto).toContain(
      `<div class="dt-msg"><span class="q">Message</span>Rejected automatically by the load check. ${hints}</div>`,
    );
    const typed = detailHtml(
      {
        ...item,
        status: "rejected",
        note: "use a bind param",
        reason: "use a bind param",
        declinedBy: "human",
        sent: `use a bind param. ${hints}`,
        result: undefined,
      },
      "hist",
      pg,
    );
    expect(typed).toContain(
      `<div class="dt-msg reason"><span class="q">Message</span>use a bind param. ${hints}</div>`,
    );
    const hintsOnly = detailHtml(
      {
        ...item,
        status: "rejected",
        note: "declined",
        declinedBy: "human",
        sent: hints,
        result: undefined,
      },
      "hist",
      pg,
    );
    expect(hintsOnly).toContain(`<div class="dt-msg"><span class="q">Message</span>${hints}</div>`);
  });

  it("keeps the load check's alert on a decided request, once, whoever decided", () => {
    const line = "Flagged heavy by the load check";
    const badge = '<span class="risk-badge heavy">';
    const auto = detailHtml(
      { ...item, approval: { source: "automatic" }, heavy: true },
      "audit",
      pg,
      true,
    );
    expect(auto).toContain('<div class="dt-sub">Approved automatically &middot; Recorded');
    expect(auto).toMatch(/<div class="dt-sub dt-heavy"><svg[^>]*>.*<\/svg><span>Flagged heavy/);
    // The request line carries the card's badge after the class badge.
    expect(auto).toMatch(
      /<div class="top">.*<span class="risk-badge heavy">.*<span class="intent">/,
    );
    const declined = detailHtml(
      { ...item, status: "rejected", declinedBy: "human", result: undefined, heavy: true },
      "hist",
      pg,
    );
    expect(declined).toContain(line);
    expect(declined).toContain(badge);
    // An auto-denied request already names the load check as who declined it.
    const denied = detailHtml(
      {
        ...item,
        status: "rejected",
        result: undefined,
        declinedBy: "load",
        autoDenied: true,
        heavy: true,
      },
      "hist",
      pg,
    );
    expect(denied).toContain("Declined by the load check");
    expect(denied).not.toContain(line);
    expect(denied).toContain(badge);
    const light = detailHtml(item, "hist", pg, true);
    expect(light).not.toContain(line);
    expect(light).not.toContain(badge);
  });

  it("tells an agent cancellation apart from an expiry, and both ran nothing", () => {
    const cancelled = detailHtml(
      { ...item, status: "expired", note: CANCELLED_NOTE, result: undefined },
      "hist",
      pg,
    );
    expect(cancelled).toContain(">Cancelled</span>");
    expect(cancelled).toContain('<div class="dt-sub">Withdrawn by the agent &middot; Resolved');
    expect(cancelled).toContain("The agent withdrew the proposal before execution.");
    const expired = detailHtml(
      { ...item, status: "expired", note: "expired", approval: undefined, result: undefined },
      "hist",
      pg,
    );
    expect(expired).toContain(">Expired</span>");
    expect(expired).toContain('<div class="dt-sub">Not decided in time &middot; Resolved');
    expect(expired).toContain("The proposal expired before execution.");
    expect(expired).not.toContain("dt-fact");
    // Approved, then withdrawn before it ran, then expired: it says who approved, not that no one did.
    const withdrawn = detailHtml(
      { ...item, status: "expired", note: "expired", result: undefined },
      "hist",
      pg,
    );
    expect(withdrawn).toContain('<div class="dt-sub">Approved by you &middot; Resolved');
    expect(
      detailHtml(
        { ...item, status: "expired", note: "expired", approval: undefined, result: undefined },
        "hist",
        pg,
      ),
    ).toContain("Not decided in time");
  });

  it("tells unconfirmed and not-run outcomes apart from a failure", () => {
    const local = (note: string) => ({ ...item, status: "failed" as const, note, outcome: note });
    const undelivered = detailHtml(
      { ...local("result not delivered"), result: undefined },
      "hist",
      pg,
    );
    expect(undelivered).toContain(">Result delivery unconfirmed</span>");
    const unknown = detailHtml(
      { ...item, status: "failed", note: "execution_unknown", result: undefined },
      "audit",
      pg,
    );
    expect(unknown).toContain(">Execution outcome unknown</span>");
    const lost = detailHtml({ ...local("lease lost"), result: undefined }, "hist", pg);
    expect(lost).toContain(">Not run</span>");
    expect(lost).toContain("Execution could not be authorized.");
    // The same words as an execution error, local or in the trail, stay a failure with them.
    for (const note of ["blocked", "lease lost", "result not delivered"]) {
      for (const source of ["hist", "audit"] as const) {
        const raw = detailHtml({ ...item, status: "failed", note, result: undefined }, source, pg);
        expect(raw).toContain(">Failed</span>");
        expect(raw).toContain(`<span class="q">Message</span>${note}</div>`);
      }
    }
  });

  // The markers are for reading: Copy SQL takes the statement exactly as it runs.
  it("shows the SQL's invisible characters spelled out and copies them as they are", () => {
    const sql = "SELECT 1 -- \u202eevil";
    const html = detailHtml({ ...item, sql }, "hist", pg);
    expect(html).toContain("SELECT 1 -- [U+202E]evil</code>");
    expect(copied(html)).toBe(sql);
  });

  it("copies the SQL with its own line endings", () => {
    const sql = "SELECT 1\r\nFROM t\rWHERE x = 1\n";
    expect(copied(detailHtml({ ...item, sql }, "audit", pg))).toBe(sql);
  });

  it("names a write's affected rows, never its empty result set, and both for RETURNING", () => {
    const write = {
      ...item,
      sql: "UPDATE invoices SET status = 'void' WHERE id = 1",
      result: { fields: [], rows: [], rowCount: 0, affectedRows: 2, truncated: false },
    };
    expect(text(fact(detailHtml(write, "hist", pg)) ?? "")).toBe(
      "UPDATE on invoices completed, affecting 2 rows.",
    );
    const returning = {
      ...write,
      sql: "UPDATE invoices SET status = 'void' WHERE id = 1 RETURNING id",
      result: {
        fields: [{ name: "id" }],
        rows: [{ id: 1 }, { id: 2 }],
        rowCount: 2,
        affectedRows: 2,
        truncated: false,
      },
    };
    expect(text(fact(detailHtml(returning, "hist", pg)) ?? "")).toBe(
      "UPDATE on invoices completed, affecting 2 rows and returning 2 rows.",
    );
    // A DROP reports a conventional zero that measures nothing.
    const drop = {
      ...write,
      sql: "DROP TABLE tmp_imports",
      result: { ...write.result, affectedRows: 0 },
    };
    expect(text(fact(detailHtml(drop, "hist", pg)) ?? "")).toBe("DROP on tmp_imports completed.");
    // So does DDL the receipt cannot name, and a zero-row DELETE keeps its real zero.
    const create = { ...drop, sql: "CREATE TABLE example (id int)" };
    expect(text(fact(detailHtml(create, "hist", pg)) ?? "")).toBe("Query completed.");
    const none = { ...drop, sql: "DELETE FROM sessions WHERE id = 0" };
    expect(text(fact(detailHtml(none, "hist", pg)) ?? "")).toBe(
      "DELETE on sessions completed, affecting 0 rows.",
    );
  });

  it("stays generic when the parse cannot vouch for the operation, and never invents a zero", () => {
    const cte = {
      ...item,
      sql: "WITH r AS (SELECT id FROM invoices) UPDATE invoices SET x = 1 WHERE id IN (SELECT id FROM r)",
      result: { fields: [], rows: [], rowCount: 0, affectedRows: 3, truncated: false },
    };
    expect(text(fact(detailHtml(cte, "hist", pg)) ?? "")).toBe(
      "Query completed, affecting 3 rows.",
    );
    const unknown = detailHtml({ ...item, result: undefined }, "audit", pg);
    expect(text(fact(unknown) ?? "")).toBe("SELECT on audit.users completed.");
    expect(unknown).toContain("Approved by you");
    const noSource = detailHtml({ ...item, approval: undefined }, "audit", pg);
    expect(noSource).toContain("Approver not recorded");
  });
});
