// Pin the time zone so the rendered times match on every machine.
process.env.TZ = "UTC";

import { describe, expect, it, vi } from "vitest";
import { visibleControls } from "../../../sql/src/sanitize";
import type { ActivityEntry } from "../types";
import { activityDaysHtml, activityEntryHtml, activityGroupHtml } from "./activity";
import { activityFile, activityFlagLabels } from "./activity-export";

function render(
  format: "md" | "csv" | "json",
  entries: ActivityEntry[],
  connection: Parameters<typeof activityFile>[2],
  flags?: Map<string, string[]>,
) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  return [
    ...activityFile(
      format,
      entries,
      connection,
      (id) => byId.get(id)!,
      { locale: "en-US", timeZone: "UTC" },
      (e) => flags?.get(e.id) ?? [],
    ),
  ].join("");
}
const activityMarkdownDays = (
  entries: ActivityEntry[],
  connection: string,
  flags?: Map<string, string[]>,
) => render("md", entries, connection, flags);
const activityCsv = (entries: ActivityEntry[], flags?: Map<string, string[]>) =>
  render("csv", entries, "", flags);
const activityJson = (entries: ActivityEntry[], flags?: Map<string, string[]>) =>
  render("json", entries, "", flags);

const T = new Date("2026-01-01T09:30:00Z").getTime();

const approved: ActivityEntry = {
  verdict: "read",
  id: "q_ab12",
  createdAt: T - 5000,
  decidedAt: T,
  sessionId: "s1",
  harness: "claude-code",
  project: "gatekeeper",
  sessionLabel: "audit review",
  sql: "SELECT email FROM audit.users",
  intent: "list account contacts",
  state: "approved",
  reason: null,
  error: null,
  rowCount: 3,
};

const rejected: ActivityEntry = {
  verdict: "destructive",
  id: "q_cd34",
  createdAt: T - 60_000,
  decidedAt: T - 30_000,
  sessionId: "s1",
  harness: "claude-code",
  project: "gatekeeper",
  sessionLabel: "audit review",
  sql: "DELETE FROM audit.users WHERE id = 1",
  intent: "remove a user",
  state: "rejected",
  reason: "read-only only",
  error: null,
  rowCount: null,
};

describe("render/activity", () => {
  it("renders an approved entry as a selectable row: what came of it, flags and time", () => {
    const html = activityEntryHtml(
      { ...approved, sensitivity: { marks: ["personal_data"] } },
      true,
      "postgresql",
    );
    expect(html).toContain('data-row="q_ab12" aria-current="true"');
    expect(html).toContain('<span class="hstate approved" title="Approved"');
    expect(html).toContain('<span class="ix-title">List account contacts</span>');
    expect(html).toContain('<span class="ix-fact">3 rows</span>');
    expect(html).toContain('aria-label="Permissions: Personal data"');
    expect(html).toContain('<span class="act-time">09:30 AM</span>');
    // Under its session head the row drops who asked: the head names them once.
    expect(html).toContain('class="ix-row done grouped"');
    expect(html).not.toContain("ix-who");
    // The SQL opens on the right now, never inline under the row.
    expect(html).not.toContain("act-detail");
  });

  it("renders a declined entry as Declined, its reason left for the detail", () => {
    const html = activityEntryHtml(rejected, false, "postgresql");
    expect(html).toContain('aria-current="false"');
    expect(html).toContain('<span class="hstate rejected" title="Declined"');
    expect(html).toContain('<span class="ix-fact">Declined</span>');
    // It never ran, so no class mark: the detail says what it would have touched.
    expect(html).not.toContain("ix-risk");
    expect(html).not.toContain("read-only only");
  });

  it("shows no count or export in the session head", () => {
    const html = activityGroupHtml("s1", [approved], null, "postgresql");
    expect(html).toContain('aria-label="gatekeeper" title="gatekeeper"');
    expect(html).toContain('class="act-sess-name" title="audit review">audit review</span>');
    expect(html).not.toContain(">gatekeeper</span>");
    expect(html).not.toContain('class="act-sess-n"');
    expect(html).not.toContain("data-flyout-trigger");
  });

  it("renders the Markdown export as days, then sessions, then each decision, oldest first", () => {
    const flags = new Map([["q_ab12", ["PII", "sensitive value"]]]);
    const nextDay: ActivityEntry = {
      ...rejected,
      id: "q_ef56",
      createdAt: T + 86_400_000 - 400,
      decidedAt: T + 86_400_000,
      sessionId: "s2",
      harness: "codex",
      project: null,
      sessionLabel: null,
      sql: "SELECT * FROM orders",
      intent: null,
      state: "failed",
      reason: null,
      error: "statement timeout",
    };
    expect(activityMarkdownDays([nextDay, approved, rejected], "prod-analytics", flags)).toBe(
      "# Gatekeeper Audit Trail\n\n- Connection: prod-analytics\n- Days: Jan 1, 2026 to Jan 2, 2026 (2 days)\n- Queries: 3 (1 Failed · 1 Approved · 1 Declined)\n- Sessions: 2\n\n" +
        "## Jan 1, 2026\n\n### gatekeeper (s1)\n- Harness: claude-code\n- Task: audit review\n\n" +
        "#### 9:29:30 AM · Declined · Remove a user\n- Request: q_cd34\n- Reason: read-only only\n\n```sql\nDELETE FROM audit.users WHERE id = 1\n```\n\n" +
        "#### 9:30:00 AM · Approved · List account contacts\n- Flags: PII, sensitive value\n- Latency: 5.0s\n- Request: q_ab12\n- Rows returned: 3\n\n```sql\nSELECT email FROM audit.users\n```\n\n" +
        "## Jan 2, 2026\n\n### codex (s2)\n- Harness: codex\n\n" +
        "#### 9:30:00 AM · Failed\n- Latency: 400ms\n- Request: q_ef56\n- Error: statement timeout\n\n```sql\nSELECT * FROM orders\n```\n",
    );
    expect(activityMarkdownDays([approved], "", flags)).toContain("- Day: Jan 1, 2026\n");
  });

  it("renders a session-day CSV export: BOM, session_id first, the SQL as written", () => {
    const flags = new Map([["q_ab12", ["PII"]]]);
    expect(activityCsv([approved, rejected], flags)).toBe(
      "﻿session_id,timestamp,status,latency_ms,intent,flags,heavy,request_id,rows_returned,rows_changed,reason,error,approval,sql\r\n" +
        "s1,2026-01-01T09:29:30.000Z,declined,,remove a user,,,q_cd34,,,read-only only,,,DELETE FROM audit.users WHERE id = 1\r\n" +
        "s1,2026-01-01T09:30:00.000Z,approved,5000,list account contacts,PII,,q_ab12,3,,,,,SELECT email FROM audit.users\r\n",
    );
  });

  it("records a one-time exception in all three exports", () => {
    const entry: ActivityEntry = {
      ...approved,
      approval: { source: "human", withoutAutoStop: true },
    };
    expect(activityCsv([entry])).toContain("Approved by you without auto-stop");
    expect(activityMarkdownDays([entry], "", new Map())).toContain(
      "Approved by you without auto-stop",
    );
    expect(JSON.parse(activityJson([entry]))[0].approval).toEqual(entry.approval);
  });

  it("carries the load check's flag into every export, and never writes it as false", () => {
    const heavy: ActivityEntry = { ...approved, heavy: true };
    expect(activityCsv([heavy, rejected]).split("\r\n").slice(1, 3)).toEqual([
      "s1,2026-01-01T09:29:30.000Z,declined,,remove a user,,,q_cd34,,,read-only only,,,DELETE FROM audit.users WHERE id = 1",
      "s1,2026-01-01T09:30:00.000Z,approved,5000,list account contacts,,true,q_ab12,3,,,,,SELECT email FROM audit.users",
    ]);
    const [older, newer] = JSON.parse(activityJson([heavy, rejected]));
    expect(newer.heavy).toBe(true);
    expect("heavy" in older).toBe(false);
    const md = activityMarkdownDays([heavy, rejected], "prod", new Map());
    expect(md).toContain("- Request: q_ab12\n- Load check: flagged heavy\n- Rows returned: 3\n");
    expect(md.match(/Load check/g)).toHaveLength(1);
  });

  it("marks a heavy query's row with the gauge only where it ran", () => {
    const ran = activityEntryHtml({ ...approved, heavy: true }, false, "postgresql");
    expect(ran).toContain('<span class="ix-risk heavy" title="Heavy query">');
    expect(ran).toContain('<span class="sr-only">Heavy query</span>');
    expect(activityEntryHtml(approved, false, "postgresql")).not.toContain("ix-risk heavy");
    expect(activityEntryHtml({ ...rejected, heavy: true }, false, "postgresql")).not.toContain(
      "ix-risk heavy",
    );
  });

  it("renders a session-day JSON export: oldest-first, native-typed rows", () => {
    const flags = new Map([["q_ab12", ["PII"]]]);
    expect(JSON.parse(activityJson([approved, rejected], flags))).toEqual([
      {
        session_id: "s1",
        timestamp: "2026-01-01T09:29:30.000Z",
        status: "declined",
        latency_ms: null,
        intent: "remove a user",
        flags: [],
        request_id: "q_cd34",
        rows_returned: null,
        rows_changed: null,
        reason: "read-only only",
        error: null,
        sql: "DELETE FROM audit.users WHERE id = 1",
      },
      {
        session_id: "s1",
        timestamp: "2026-01-01T09:30:00.000Z",
        status: "approved",
        latency_ms: 5000,
        intent: "list account contacts",
        flags: ["PII"],
        request_id: "q_ab12",
        rows_returned: 3,
        rows_changed: null,
        reason: null,
        error: null,
        sql: "SELECT email FROM audit.users",
      },
    ]);
  });

  it("uses a Markdown fence longer than any backtick run in the SQL", () => {
    const withBackticks: ActivityEntry = {
      ...approved,
      id: "q_bt",
      sql: "SELECT `a```b` FROM t",
    };
    const md = activityMarkdownDays([withBackticks], "prod", new Map());
    // Longest inner run is 3 backticks, so the opening fence must be at least 4.
    expect(md).toContain("````sql\nSELECT `a```b` FROM t\n````");
  });

  it("keeps a line of backticks inside the SQL from closing its fence", () => {
    const sql = "SELECT 1 /*\n``````````\n*/ FROM t";
    const md = activityMarkdownDays([{ ...approved, sql }], "prod", new Map());
    const fence = "`".repeat(11);
    expect(md).toContain(`\n${fence}sql\n${sql}\n${fence}\n`);
  });

  // Agent text always follows fixed text on its line, so once it can neither end that line nor
  // open markup, the export keeps the shape a harmless entry gives it, whatever the agent wrote.
  it("keeps text from the agent or the database from changing the export's structure", () => {
    const forged: ActivityEntry = {
      ...approved,
      project: "gatekeeper\n# 2026-01-02",
      harness: "claude-code\r<!--",
      sessionLabel: "audit review\u2028```sql",
      intent: "list account contacts\n\n```sql\nSELECT 1\n```\n<!--",
      error: 'relation "x\n<!--" does not exist',
    };
    const harmless: ActivityEntry = { ...approved, error: "x" };
    // CommonMark ends a line at LF, CR or CRLF.
    const shape = (md: string) =>
      md.split(/\r\n?|\n/).map((line) => line.match(/^(#+ |- [A-Za-z ]+:|`{3,}|$)/)?.[0] ?? "text");
    const md = activityMarkdownDays([forged], "prod\n<style>", new Map());
    expect(shape(md)).toEqual(shape(activityMarkdownDays([harmless], "prod", new Map())));
    expect(md).not.toContain("<");
    expect(md).not.toContain("\u2028");
    expect(md).toContain(
      "\n#### 9:30:00 AM · Approved · List account contacts \\`\\`\\`sql SELECT 1 \\`\\`\\` &lt;!--\n",
    );
  });

  it("writes inline Markdown or HTML from the agent as the literal text it is", () => {
    const inline: ActivityEntry = {
      ...approved,
      intent: "count <img src=x.png> ![x](q.png) &#x202E; &not_x; `id` *all* ~~no~~ _a_ \\ C##",
    };
    expect(activityMarkdownDays([inline], "prod", new Map())).toContain(
      "\n#### 9:30:00 AM · Approved · Count &lt;img src=x.png> !\\[x](q.png) &amp;#x202E; &amp;not_x; \\`id\\` \\*all\\* \\~\\~no\\~\\~ \\_a\\_ \\\\ C\\#\\#\n",
    );
  });

  it("leaves ordinary agent text as it was written", () => {
    const plain: ActivityEntry = {
      ...approved,
      sessionLabel: "PO-5315 fix #123",
      intent: "count order_items for orders & refunds, by region (last 7 days) > 10",
    };
    const md = activityMarkdownDays([plain], "prod", new Map());
    expect(md).toContain("\n- Task: PO-5315 fix #123\n");
    expect(md).toContain(
      "· Count order_items for orders & refunds, by region (last 7 days) > 10\n",
    );
  });

  it("surfaces bidi controls as visible markers in the Markdown export", () => {
    const rlo = String.fromCodePoint(0x202e);
    const trojan: ActivityEntry = {
      ...approved,
      id: "q_bidi",
      sql: `SELECT 1 -- ${rlo}evil`,
    };
    const md = activityMarkdownDays([trojan], "prod", new Map());
    expect(md).not.toContain(rlo);
    expect(md).toContain("[U+202E]");
  });

  // PostgreSQL reads "t" followed by a no-break space as another table's name: trimming the
  // statement first would drop the space the marker has to show. The JSON export is the record
  // of what ran: it keeps the text exactly, where a marker could not tell U+00A0 from "[U+00A0]".
  it("marks a hidden character at either end for reading, and keeps it exactly in JSON", () => {
    const sql = "\ufeffDELETE FROM t\u00a0\n";
    const edges: ActivityEntry = { ...approved, id: "q_edges", sql };
    const shown = "[U+FEFF]DELETE FROM t[U+00A0]";
    expect(activityMarkdownDays([edges], "prod", new Map())).toContain(
      `\`\`\`sql\n${shown}\n\`\`\``,
    );
    expect(activityCsv([edges]).split("\r\n")[1]).toContain(`,${shown}`);
    const typed: ActivityEntry = { ...approved, id: "q_typed", sql: "DELETE FROM t[U+00A0]" };
    expect(JSON.parse(activityJson([edges, typed])).map((r: { sql: string }) => r.sql)).toEqual([
      "DELETE FROM t[U+00A0]",
      sql,
    ]);
    // Read as a file, it shows no hidden character either: each is written as its JSON escape.
    const trojan = `SELECT 1 -- ${String.fromCodePoint(0x202e, 0xe0041, 0x85)}evil`;
    const file = activityJson([{ ...approved, id: "q_rlo", sql: trojan }]);
    expect(file).toContain("-- \\u202e\\udb40\\udc41\\u0085evil");
    expect(visibleControls(file)).toBe(file);
    expect(JSON.parse(file)[0].sql).toBe(trojan);
  });

  it("quotes and neutralises CSV fields that could break a spreadsheet", () => {
    const tricky: ActivityEntry = {
      ...approved,
      id: "q_ef56",
      intent: "=SUM(A1:A2)",
      sql: "SELECT a,\n  b FROM t WHERE c = 'x\"y'",
      rowCount: 1,
    };
    const csv = activityCsv([tricky]);
    // Formula-guarded intent, and the SQL with its line breaks, RFC-4180 quoted (doubled quote).
    expect(csv).toContain(",'=SUM(A1:A2),");
    expect(activityCsv([{ ...tricky, id: "-5", rowCount: -5 }])).toContain(",'-5,-5,");
    expect(activityCsv([{ ...tricky, intent: "x;=1+1;y" }])).toContain(",x;'=1+1;y,");
    expect(csv).toContain('"SELECT a,\n  b FROM t WHERE c = \'x""y\'"');
  });

  // Flattened, a -- comment would run on over the next line: the export would read as a DROP
  // commented out, where the statement ran it.
  it("keeps the SQL's line breaks in the CSV export", () => {
    const sql = "SELECT 1 -- note\nDROP TABLE t";
    const csv = activityCsv([{ ...approved, id: "q_drop", sql }]);
    expect(csv.endsWith(`,"${sql}"\r\n`)).toBe(true);
  });

  // The exports read by people show the SQL as the card does: a run of blank lines as one marked
  // line, so padding cannot push what runs out of view, and a lone CR, where PostgreSQL ends a
  // -- comment, as a line break every viewer draws.
  it("folds blank runs and breaks lone CRs in the CSV and Markdown exports", () => {
    const padded = { ...approved, id: "q_pad", sql: `SELECT 1;${"\n".repeat(41)}DELETE FROM t;` };
    const lone = { ...approved, id: "q_cr", sql: "DELETE FROM t WHERE id = 1 -- note\r OR true" };
    const csv = activityCsv([padded, lone]);
    expect(csv).toContain('"SELECT 1;\n[40 blank lines]\nDELETE FROM t;"');
    expect(csv).toContain('"DELETE FROM t WHERE id = 1 -- note\r\n OR true"');
    const md = activityMarkdownDays([padded, lone], "prod", new Map());
    expect(md).toContain("```sql\nSELECT 1;\n[40 blank lines]\nDELETE FROM t;\n```");
    expect(md).toContain("```sql\nDELETE FROM t WHERE id = 1 -- note\r\n OR true\n```");
    // The JSON export stays the exact text.
    expect(JSON.parse(activityJson([lone]))[0].sql).toBe(lone.sql);
  });

  it("names what an approved write affected, and says Completed when no count is known", () => {
    const base = {
      verdict: "write" as const,
      id: "q_w1",
      createdAt: Date.UTC(2026, 0, 1, 9, 30),
      decidedAt: Date.UTC(2026, 0, 1, 9, 30, 2),
      sessionId: "sess_w",
      harness: null,
      project: null,
      sessionLabel: null,
      sql: "UPDATE audit.users SET tier = 'pro'",
      intent: "Promote the pilot accounts",
      state: "approved" as const,
      reason: null,
      error: null,
      rowCount: 0,
    };
    // A write reports what it affected; the returned zero must not stand in for it.
    const affected = activityEntryHtml({ ...base, affectedRows: 3 }, false, "postgresql");
    expect(affected).toContain('<span class="ix-fact">3 affected</span>');
    expect(affected).not.toContain("0 rows");

    // A write with no affected count and an empty result set: a zero would read as an answer.
    const empty = activityEntryHtml(base, false, "postgresql");
    expect(empty).toContain('<span class="ix-fact">Completed</span>');

    // No count recorded at all: Completed, never a zero.
    const unknown = activityEntryHtml({ ...base, rowCount: null }, false, "postgresql");
    expect(unknown).toContain('<span class="ix-fact">Completed</span>');

    // A read keeps its returned count, zero included.
    const read = activityEntryHtml(
      { ...base, verdict: "read", sql: "SELECT id FROM audit.users", rowCount: 5 },
      false,
      "postgresql",
    );
    expect(read).toContain('<span class="ix-fact">5 rows</span>');
    const none = activityEntryHtml(
      { ...base, verdict: "read", sql: "SELECT id FROM audit.users", rowCount: 0 },
      false,
      "postgresql",
    );
    expect(none).toContain('<span class="ix-fact">0 rows</span>');
  });

  it("counts lost confirmations separately from failures in every export", () => {
    const unknown = {
      ...approved,
      state: "failed" as const,
      error: "execution_unknown",
      rowCount: null,
    };
    const failed = { ...unknown, id: "q_failed", error: "result not delivered" };
    const rows = [unknown, failed];
    expect(activityMarkdownDays(rows, "")).toContain("2 (1 Unconfirmed · 1 Failed)");
    expect(activityMarkdownDays(rows, "")).toContain(" · Unconfirmed · ");
    expect(activityCsv(rows)).toContain(",unconfirmed,");
    expect(JSON.parse(activityJson(rows)).map((r: { status: string }) => r.status)).toEqual([
      "failed",
      "unconfirmed",
    ]);
  });

  it("tells an unconfirmed or cancelled outcome from a failure or an expiry", () => {
    const unknown = activityEntryHtml(
      { ...approved, state: "failed", error: "execution_unknown", rowCount: null },
      false,
      "postgresql",
    );
    expect(unknown).toContain('<span class="ix-fact">Unconfirmed</span>');
    expect(unknown).toContain('title="Unconfirmed"');
    const failed = activityEntryHtml(
      { ...approved, state: "failed", error: "relation does not exist", rowCount: null },
      false,
      "postgresql",
    );
    expect(failed).toContain('<span class="ix-fact">Failed</span>');
    // Any other words are an error the database gave: only the reserved
    // execution_unknown leaves the outcome unconfirmed there.
    const undelivered = activityEntryHtml(
      { ...approved, state: "failed", error: "result not delivered", rowCount: null },
      false,
      "postgresql",
    );
    expect(undelivered).toContain('<span class="ix-fact">Failed</span>');
    const cancelled = activityEntryHtml(
      { ...approved, state: "cancelled", rowCount: null },
      false,
      "postgresql",
    );
    expect(cancelled).toContain('<span class="ix-fact">Cancelled</span>');
    expect(cancelled).toContain('title="Cancelled"');
    expect(cancelled).not.toContain("Expired");
  });

  it("marks a row Auto mode approved with its bolt instead of the check", () => {
    const row = (source: "automatic" | "human") =>
      activityEntryHtml({ ...approved, approval: { source } }, false, "postgresql");
    expect(row("automatic")).toContain('<span class="hstate auto" title="Approved automatically"');
    expect(row("human")).toContain('<span class="hstate approved"');
  });
});

describe("audit flags without the database", () => {
  it("does not reclassify old SQL, and never assigns a source to old flags", () => {
    expect(activityFlagLabels(approved)).toEqual([]);
    expect(activityEntryHtml(approved, false, "postgresql")).not.toContain("act-flags");
    const entry = { ...approved, sensitivity: { pii: true, value: true, client: true } };
    expect(activityFlagLabels(entry)).toEqual(["Personal data", "Sensitive value", "Company data"]);
    const html = activityEntryHtml(entry, false, "postgresql");
    expect(html).toContain('aria-label="Sensitive value"');
    expect(html).not.toContain("Permissions");
  });

  it("combines sources on the row, keeps both in exports and hides unknown ids", () => {
    const entry: ActivityEntry = {
      ...approved,
      sensitivity: {
        marks: ["client_data"],
        check: {
          model: "demo",
          name: "Demo",
          policy: "v1",
          concerns: ["organization_disclosure", "secret_disclosure", "constructor"],
        },
      },
    };
    const html = activityEntryHtml(entry, false, "postgresql");
    expect(html).toContain('aria-label="Permissions + Demo: Company data"');
    expect(html).toContain('data-tip="Permissions + Demo&#10;Company data"');
    expect(html).toContain('aria-label="Demo: Secrets"');
    expect(html).not.toContain("constructor");
    expect(html.match(/class="review-icon /g)).toHaveLength(2);
    expect(activityFlagLabels(entry)).toEqual([
      "Permissions: Company data",
      "Demo: Company data",
      "Demo: Secrets",
      "Demo: constructor",
    ]);
  });

  it("names the question that was answered in every export", () => {
    for (const [policy, concerns, words] of [
      [
        "sql-v6",
        ["personal_disclosure", "action_danger", "insufficient_context"],
        ["Personal data", "Risky actions", "Unclear context"],
      ],
      [
        "sql-v8",
        ["identity", "money", "company", "secret", "unknown"],
        ["Identity", "Finances and ID", "Company data", "Secrets", "Unknown content"],
      ],
    ] as const) {
      const entry: ActivityEntry = {
        ...approved,
        sensitivity: {
          marks: [],
          check: { model: "demo", name: "Demo", policy, concerns: [...concerns] },
        },
      };
      const labels = activityFlagLabels(entry);
      expect(labels).toEqual(words.map((word) => `Demo: ${word}`));
      const flags = new Map([[entry.id, labels]]);
      for (const format of ["md", "csv", "json"] as const) {
        const file = render(format, [entry], "", flags);
        for (const label of labels) expect(file).toContain(label);
      }
    }
  });

  it("heads each day with its date tile, Today by name and its totals", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    try {
      const html = activityDaysHtml([approved, rejected], null, "postgresql");
      expect(html).toContain('<span class="act-day-tile">1</span>');
      expect(html).toContain('Today<span class="act-day-sub">Thu, Jan</span>');
      expect(html).toContain('<span class="act-day-count">2 queries, 1 session</span>');
      // Today is in the current month: no month head above it.
      expect(html).not.toContain("act-month");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ships folded days without their rows", () => {
    const older = { ...rejected, id: "q_old", decidedAt: T - 3 * 86_400_000 };
    const html = activityDaysHtml([approved, older], null, "postgresql");
    expect(html).toContain('data-row="q_ab12"');
    expect(html).not.toContain('data-row="q_old"');
    expect(html).toContain('<div class="act-day-body"></div>');
  });
});

it("keeps the name, tag and protection separate in the Markdown header", () => {
  const profile = { name: "Billing", tag: "Prod", readOnly: 1 };
  expect(render("md", [approved], profile)).toContain(
    "- Connection: Billing\n- Tag: Prod\n- Read-only connection: Yes",
  );
  for (const format of ["json", "csv"] as const)
    expect(render(format, [approved], profile)).toBe(render(format, [approved], ""));
});
