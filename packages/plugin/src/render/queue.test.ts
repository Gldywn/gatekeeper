import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyQuery } from "../../../sql/src/classify";
import { engineFor } from "../../../sql/src/engine";
import { formatSql } from "../../../sql/src/format";
import type { LoadResult } from "../../../sql/src/load";
import { helpCircleIcon } from "../../../ui/src/icons";
import {
  accessMatrix,
  cardHtml,
  loadInner,
  paintLegend,
  popX,
  runningActions,
  sensitiveLegend,
  sqlBlockHtml,
  sqlBody,
  UNTRACED_NOTE,
} from "../../../ui/src/render/queue";
import type { Card, RunState, SessionMeta } from "../../../ui/src/types";
import { confirmHtml, runSentence } from "./confirm";

// What Copy SQL puts on the clipboard: the attribute as the HTML parser hands it over, read as JSON.
const copiedSql = (html: string): string | undefined => {
  const raw = /data-copy-sql="([^"]*)"/.exec(html)?.[1];
  return raw === undefined
    ? undefined
    : JSON.parse(
        raw
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&"),
      );
};

// Byte-for-byte lock on the extracted builders: one ready read-only card whose
// schema annotation and open deny draft exercise every conditional branch.

const T = new Date("2026-01-01T00:00:00Z").getTime();

const session: SessionMeta = {
  sessionId: "s1",
  harness: "claude-code",
  harnessVersion: null,
  project: "gatekeeper",
  sessionLabel: "audit review",
};

const card: Card = {
  id: "q_ab12",
  sql: "SELECT email, company_name FROM audit.users WHERE email = 'jane@acme.io'",
  intent: "check a user's email",
  createdAt: T - 12_000,
  expiresAt: T + 90_000,
  leaseId: "lease-1",
  leaseExpiresAt: T + 90_000,
  sessionId: "s1",
  session,
  state: "ready",
  endSeen: true,
  schema: {
    tables: ["audit.users"],
    pii: ["email"],
    client: ["company_name"],
    complete: true,
  },
};

const denyDrafts = new Map<string, string>([["q_ab12", "use a bind param"]]);

// clock()/relAge() read Date.now(); freeze it so the lease and age render stably.
beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("render/queue", () => {
  it("renders a ready card: request, tables, legend, SQL, then the decision with its expiry", () => {
    const html = cardHtml(card, "postgresql", denyDrafts);
    expect(html).toContain('<div class="card " data-card="q_ab12">');
    expect(html).toContain('<span class="intent">Check a user\'s email</span>');
    expect(html).toContain('<div class="meta">q_ab12 &middot; Requested 12s ago</div>');
    // Tables by role, before the SQL; the read's table comes from the column analysis.
    expect(html).toContain('<div class="cs-matrix" id="cm-q_ab12"><table class="mx">');
    expect(html).toContain('<th scope="row" class="nm">audit.users</th><td class="mk on read">');
    // The legend names each category the SQL marks, with its count and a mark that says it
    // opens; focus names its objects. The value the agent typed is never one of them.
    expect(html).toContain(
      `<span class="lg-slot"><button class="lg pii" type="button" aria-describedby="lg-pii-q_ab12"><span class="sw">Possible PII</span><span class="ct">1</span><span class="lg-hint">${helpCircleIcon}</span></button><span class="lg-pop" id="lg-pii-q_ab12" role="tooltip">email</span></span>`,
    );
    expect(html).toContain(
      '<span class="lg-pop" id="lg-client-q_ab12" role="tooltip">company_name</span>',
    );
    expect(html).not.toContain("lg-val");
    expect(html).not.toContain("sensitive-val");
    expect(html).not.toContain(UNTRACED_NOTE);
    expect(html.indexOf('id="cs-q_ab12"')).toBeLessThan(html.indexOf('<pre class="sql">'));
    expect(html).toContain('<span class="pii-col" title="Possible PII">email</span>');
    expect(html).toContain(
      "data-copy-sql=\"&quot;SELECT email, company_name FROM audit.users WHERE email = 'jane@acme.io'&quot;\"",
    );
    // The decision closes the card: actions, the open deny draft, then the expiry.
    expect(html).toContain('<div class="dbar"><div class="actions">');
    expect(html).toContain('value="use a bind param"');
    expect(html).toContain(
      '<span class="nb-due">Expires in <span class="lease">1:30</span></span>',
    );
    // The expiry left the title line.
    expect(html).not.toMatch(
      /<div class="top">[\s\S]*?class="lease"[\s\S]*?<\/div>\s*<div class="meta">/,
    );
  });

  const noDrafts = new Map<string, string>();
  function ready(id: string, sql: string): Card {
    return {
      id,
      sql,
      createdAt: T - 1000,
      expiresAt: T + 90_000,
      leaseId: "l",
      leaseExpiresAt: T + 90_000,
      sessionId: "s1",
      session,
      state: "ready",
      endSeen: true,
    };
  }

  it("leaves a read card unchanged: no badge, plain enabled Approve", () => {
    const html = cardHtml(ready("q1", "SELECT 1"), "postgresql", noDrafts, "read");
    expect(html).toContain('class="card "');
    expect(html).not.toContain("risk-badge");
    expect(html).toContain('data-approve="q1" >Approve</button>');
  });

  it("uses the run hint only for a direct approval, with other blockers first", () => {
    const write = { ...ready("q2", "UPDATE logs SET id = 1"), endSeen: false };
    const held = cardHtml(write, "postgresql", noDrafts, "write", false, false);
    expect(held).toContain("Scroll to the end of the statement to run it.");
    expect(held).toContain('data-approve="q2" aria-describedby="gate-q2" disabled');
    expect(held).toContain("More below");
    const blocked = cardHtml(write, "postgresql", noDrafts, "read", false, false);
    expect(blocked).toContain("Write mode is required");
    expect(blocked).not.toContain("Scroll to the end");
    const confirm = cardHtml(write, "postgresql", noDrafts, "write", false, true);
    expect(confirm).not.toContain("Scroll to the end");
    expect(confirm).toContain('data-approve="q2" >Approve write</button>');
    const reopened = cardHtml({ ...write, sqlPinned: true }, "postgresql", noDrafts, "write");
    expect(reopened).toContain('<pre class="sql pinned">');
  });

  it("renders a write card in write mode: amber badge, Approve write, the table under Write", () => {
    const html = cardHtml(
      ready("q2", "INSERT INTO logs (id) VALUES (1)"),
      "postgresql",
      noDrafts,
      "write",
    );
    expect(html).toContain('class="card write"');
    expect(html).toContain('<span class="risk-badge write">Write</span>');
    expect(html).toContain('<th scope="row" class="nm">logs</th>');
    expect(html).toContain('<td class="mk on write">');
    expect(html).toContain('data-approve="q2" >Approve write</button>');
    expect(html).not.toContain("nb-msg");
  });

  it("blocks a write card in read mode, the reason written above a disabled Approve", () => {
    const html = cardHtml(
      ready("q3", "INSERT INTO logs (id) VALUES (1)"),
      "postgresql",
      noDrafts,
      "read",
    );
    expect(html).toContain('class="card write blocked"');
    expect(html).toContain('<div class="nb-msg" id="gate-q3">');
    expect(html).toContain("Write mode is required to approve this query.");
    expect(html).toContain(
      'data-approve="q3" aria-describedby="gate-q3" disabled>Approve write</button>',
    );
    expect(html.indexOf('id="gate-q3"')).toBeLessThan(html.indexOf('data-approve="q3"'));
  });

  it("renders a destructive card in destructive mode: red badge, red Approve, the table under Delete", () => {
    const html = cardHtml(
      ready("q4", "DELETE FROM users WHERE id = 1"),
      "postgresql",
      noDrafts,
      "destructive",
    );
    expect(html).toContain('class="card destructive"');
    expect(html).toContain('<span class="risk-badge destructive">Destructive</span>');
    expect(html).toContain('class="btn approve destructive"');
    expect(html).toContain(">Approve destructive</button>");
    expect(html).toContain('<td class="mk on delete">');
  });

  it("blocks a destructive card in write mode with the destructive-mode note", () => {
    const html = cardHtml(ready("q5", "DROP TABLE users"), "postgresql", noDrafts, "write");
    expect(html).toContain('class="card destructive blocked"');
    expect(html).toContain("Destructive mode is required to approve this query.");
    expect(html).toContain("disabled>Approve destructive</button>");
  });

  // A row per table, with the role cells it plays: Read, Write, Delete.
  const roles = (html: string, table: string) => {
    const row = html.match(new RegExp(`<tr><th scope="row" class="nm">${table}</th>(.*?)</tr>`));
    return [...(row?.[1].matchAll(/<td class="mk( on (\w+))?">/g) ?? [])].map((m) => m[2] ?? "-");
  };

  it("shows both the written and the read table of a mixed INSERT ... SELECT", () => {
    const html = cardHtml(
      ready("q6", "INSERT INTO audit SELECT * FROM users"),
      "postgresql",
      noDrafts,
      "write",
    );
    expect(roles(html, "audit")).toEqual(["-", "write", "-"]);
    expect(roles(html, "users")).toEqual(["read", "-", "-"]);
  });

  it("labels every removal Delete and every other change Write", () => {
    for (const sql of ["DROP TABLE users", "DELETE FROM users WHERE id = 1", "TRUNCATE users"]) {
      const html = cardHtml(ready("q10", sql), "postgresql", noDrafts, "destructive");
      expect(roles(html, "users"), sql).toEqual(["-", "-", "delete"]);
    }
    const update = cardHtml(
      ready("q11", "UPDATE users SET name = 'x'"),
      "postgresql",
      noDrafts,
      "write",
    );
    expect(roles(update, "users")).toEqual(["-", "write", "-"]);
  });

  it("names the target of a SELECT ... INTO, not just the table it reads", () => {
    const html = cardHtml(
      ready("q8", "SELECT * INTO staging_copy FROM crm.people"),
      "postgresql",
      noDrafts,
      "destructive",
    );
    expect(roles(html, "staging_copy")).toEqual(["-", "write", "-"]);
    expect(roles(html, "crm.people")).toEqual(["read", "-", "-"]);
  });

  it("names the file a MySQL INTO OUTFILE exports to", () => {
    const html = cardHtml(
      ready("q9", "SELECT id, email INTO OUTFILE '/tmp/people.csv' FROM crm.people"),
      "mysql",
      noDrafts,
      "destructive",
    );
    expect(roles(html, "/tmp/people.csv")).toEqual(["-", "write", "-"]);
  });

  it("keeps a multi-statement query blocked even in destructive mode", () => {
    const html = cardHtml(
      ready("q7", "SELECT 1; DROP TABLE t"),
      "postgresql",
      noDrafts,
      "destructive",
    );
    expect(html).toContain("blocked");
    expect(html).toContain("A single, non-empty SQL statement is required.");
    expect(html).toContain("disabled");
  });

  it("blocks a write by a read-only connection even with write mode armed", () => {
    const html = cardHtml(
      ready("q8", "INSERT INTO logs (id) VALUES (1)"),
      "postgresql",
      noDrafts,
      "write",
      true,
    );
    expect(html).toContain('class="card write blocked"');
    expect(html).toContain("A writable connection is required to run this write.");
    expect(html).toContain(
      'data-approve="q8" aria-describedby="gate-q8" disabled>Approve write</button>',
    );
  });

  // No class is guessed: the same card, in every mode, with Approve opening its confirmation.
  it("guesses no class for a statement no parser read, whatever the mode", () => {
    const sql = "SELECT j.v FROM t JOIN JSON_TABLE(t.doc, '$[*]' COLUMNS (v INT PATH '$')) j";
    for (const mode of ["read", "write", "destructive"] as const) {
      const html = cardHtml(ready("q12", sql), "mysql", noDrafts, mode, true);
      expect(html, mode).toContain('class="card unknown"');
      expect(html, mode).toContain('<span class="risk-badge unknown">Unknown</span>');
      expect(html, mode).toContain(
        "Gatekeeper cannot read this statement. Its tables, sensitive data and load were not checked. Waiting for your review.",
      );
      expect(html, mode).toContain(
        '<button class="btn approve" type="button" data-approve="q12" >Approve</button>',
      );
      expect(html, mode).not.toContain('<table class="mx">');
      expect(html, mode).not.toMatch(/classification is a guess|Destructive mode is required/);
    }
    // A batch it cannot read stays blocked, and a parsed statement carries no note.
    const batch = cardHtml(ready("q13", `${sql}; DROP TABLE t`), "mysql", noDrafts, "destructive");
    expect(batch).toContain('class="card unknown blocked"');
    expect(batch).toContain("A single, non-empty SQL statement is required.");
    expect(cardHtml(card, "postgresql", denyDrafts)).not.toContain("cannot read this statement");
  });

  // No scanner reads SQL Server's brackets: read or not, [a  b\c] shows as written.
  it("shows a statement no parser read as written", () => {
    const sql = "SELECT [a  b\\c] FROM t";
    const text = (html: string) =>
      /<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(html)?.[1].replace(/<[^>]+>/g, "");
    expect(text(cardHtml(ready("q14", sql), "sqlserver", noDrafts))).toBe(sql);
    const modal = {
      tone: "destructive",
      heading: "",
      body: "",
      sql,
      confirmLabel: "",
      databaseType: "sqlserver",
    } as const;
    const confirm = (verbatim: boolean) => confirmHtml({ ...modal, verbatim, onConfirm: () => {} });
    expect(text(confirm(true))).toBe(sql);
    expect(text(confirm(false))).toBe(sql);
    // SQL Server ends the string at the second quote and runs the DROP: nothing may colour it
    // as part of a string, so a statement no parser read carries no colour at all.
    const hidden = "SELECT '\\' DROP TABLE users -- '";
    const body = /<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(
      cardHtml(ready("q15", hidden), "sqlserver", noDrafts),
    )?.[1];
    expect(body).toBe(hidden);
  });

  // Padding must not push what runs out of the confirm's box: two or more blank lines in a row
  // show as one marked line, on the card and in the confirm; the copy keeps the text as sent.
  it("marks a run of blank lines in a statement no parser read", () => {
    const shown = (sql: string) => sqlBody(sql, true, "postgresql");
    expect(shown("SELECT 1\n\n\n\nKILL 52")).toBe("SELECT 1\n[3 blank lines]\nKILL 52");
    expect(shown("\n \n\t\nSELECT 1")).toBe("[3 blank lines]\nSELECT 1");
    expect(shown("SELECT 1\n\n\n")).toBe("SELECT 1\n[2 blank lines]\n");
    expect(shown("SELECT 1\r\n\r\n\r\nKILL 52")).toBe(
      "SELECT 1&#13;\n[2 blank lines]&#13;\nKILL 52",
    );
    // A lone CR shows as a line break, so it counts as one.
    const cr = '<span class="cr">&#13;</span>';
    expect(shown(`SELECT 1${"\r".repeat(300)}KILL 52`)).toBe(
      `SELECT 1${cr}[299 blank lines]${cr}KILL 52`,
    );
    // One blank line, and a final line break, stay as written.
    expect(shown("SELECT 1\n  \nFROM t\n")).toBe("SELECT 1\n  \nFROM t\n");
    // A parsed statement is formatted as before.
    expect(sqlBody("SELECT 1\n\n\n\nFROM t", false, "postgresql")).not.toContain("blank lines");
    const sql = `SELECT \`a\` FROM t${"\n".repeat(300)}KILL 52`;
    const card = cardHtml(ready("q16", sql), "postgresql", noDrafts);
    expect(card).toContain("FROM t\n[299 blank lines]\nKILL 52");
    expect(copiedSql(card)).toBe(sql);
    const modal = { tone: "destructive", heading: "", body: "", sql, confirmLabel: "" } as const;
    const verbatim = confirmHtml({ ...modal, verbatim: true, onConfirm: () => {} });
    expect(verbatim).toContain("[299 blank lines]");
    // No box of its own cuts it in the confirm: Run follows the whole statement.
    expect(verbatim).toContain('<pre class="sql confirm-sql verbatim">');
    expect(confirmHtml({ ...modal, onConfirm: () => {} })).toContain(
      '<pre class="sql confirm-sql">',
    );
  });

  // The human approves the text that runs: what the HTML parser hands the page, where a raw CR
  // reads as LF, must be that text, line endings included.
  it("copies and shows a statement with its own line endings", () => {
    const parsed = (html: string) =>
      html
        .replace(/\r\n?/g, "\n")
        .replace(/&#13;/g, "\r")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
    const copied = copiedSql;
    const text = (html: string) => parsed(html.replace(/<[^>]+>/g, ""));
    const shown = (html: string) =>
      text(/<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(html)?.[1] ?? "");
    const modal = { tone: "destructive", heading: "", body: "", confirmLabel: "" } as const;
    const confirm = (sql: string, verbatim: boolean) =>
      confirmHtml({ ...modal, sql, verbatim, onConfirm: () => {} });

    // A parsed statement is laid out anew, and the CRLF inside its literal is kept.
    const parsedSql = "SELECT id,\r\n  'a\r\nb' AS note\r\nFROM t\r\n";
    const card = cardHtml(ready("q17", parsedSql), "postgresql", noDrafts);
    expect(copied(card)).toBe(parsedSql);
    expect(shown(card)).toBe("SELECT\n  id,\n  'a\r\nb' AS note\nFROM t");
    expect(copied(confirm(parsedSql, false))).toBe(parsedSql);

    // A statement no parser read is shown as sent, every line break its own.
    const unread = "SELECT [a  b]\r\nFROM t\r\n\r\nWHERE x = 1\nAND y = 2\rKILL 52\r\n";
    const unreadCard = cardHtml(ready("q18", unread), "sqlserver", noDrafts);
    expect(copied(unreadCard)).toBe(unread);
    expect(shown(unreadCard)).toBe(unread);
    expect(copied(confirm(unread, true))).toBe(unread);
    expect(shown(confirm(unread, true))).toBe(unread);
    // Runs of blank lines keep their marker, with the break the run ended on.
    expect(
      shown(cardHtml(ready("q19", "SELECT 1\r\n\r\n\r\n\r\nKILL 52"), "sqlserver", noDrafts)),
    ).toBe("SELECT 1\r\n[3 blank lines]\r\nKILL 52");

    // A lone CR keeps its own line on screen: PostgreSQL ends the comment there and runs the DROP.
    const lone = "SELECT 1 -- note\rDROP TABLE t";
    const loneBody = sqlBody(lone, true, "postgresql");
    expect(loneBody).toBe('SELECT 1 -- note<span class="cr">&#13;</span>DROP TABLE t');
    expect(text(loneBody)).toBe(lone);
    // The display's tokenizer reads past the CR, so the parsed path keeps the break as well.
    const batch = "SELECT 1 -- x\r; DROP TABLE t";
    const batchCard = cardHtml(ready("q21", batch), "postgresql", noDrafts, "destructive");
    expect(batchCard).toContain('-- x<span class="cr">&#13;</span>; DROP TABLE t');
    expect(copied(batchCard)).toBe(batch);
    expect(sqlBody("SELECT 'a\rb' FROM t", false, "postgresql")).toContain(
      '<span class="st">\'a<span class="cr">&#13;</span>b\'</span>',
    );
    // A run's marker takes the break the run ended on.
    expect(sqlBody("SELECT 1\n\r\n\rKILL 52", true, "postgresql")).toBe(
      'SELECT 1\n[2 blank lines]<span class="cr">&#13;</span>KILL 52',
    );
    // A mark that ends between CR and LF does not split the pair into two breaks.
    const marks = { tables: [], pii: ["email\r"], client: [], complete: true };
    const split = sqlBody(
      "SELECT doc#>>'{email\r\nx_id,\"email\r\"}' FROM t",
      false,
      "postgresql",
      marks,
    );
    expect(split).toContain(">email&#13;</span>\nx_id");
    expect(split.match(/class="cr"/g)).toEqual(['class="cr"']);
    expect(split).toContain('&quot;email<span class="cr">&#13;</span>&quot;');

    // An LF statement is untouched.
    const lf = "SELECT [a  b]\nFROM t\n";
    expect(sqlBody(lf, true, "postgresql")).toBe(lf);
    expect(copied(cardHtml(ready("q20", lf), "sqlserver", noDrafts))).toBe(lf);

    // SQL that spells the reference or the mark itself stays text, on both paths.
    const spelled = `SELECT '&#13;<span class="cr">'`;
    expect(sqlBody(spelled, true, "postgresql")).toBe(
      "SELECT '&amp;#13;&lt;span class=&quot;cr&quot;&gt;'",
    );
    expect(sqlBody(`${spelled} FROM t`, false, "postgresql")).not.toContain('<span class="cr">');
  });

  // The layout may move what lies between tokens, never what one holds: every string, quoted
  // name, dollar body and comment reads on the card as it runs, laid out or as written.
  it.each([
    // A dollar quote, tagged or not, holds whatever lies between its tags.
    ["postgresql", "SELECT $$a\nb$$ AS note", ["$$a\nb$$"], true],
    ["postgresql", "SELECT $t$a   b$t$ AS note", ["$t$a   b$t$"], true],
    ["postgresql", "SELECT $$it's  x$$ AS a, 'y' AS b", ["$$it's  x$$", "'y'"], true],
    // A literal keeps its prefix, and a string continued on the next line its break.
    ["postgresql", "SELECT E'a\\n' AS e, U&'d\\0061t' AS u", ["E'a\\n'", "U&'d\\0061t'"], true],
    ["postgresql", "SELECT B'01' AS b, X'1F' AS x", ["B'01'", "X'1F'"], true],
    ["postgresql", "SELECT 'a'\n'b' AS s", ["'a'\n'b'"], true],
    // A quoted name ending in a backslash, and names outside ASCII.
    ["postgresql", 'SELECT "C:\\", "  x  " FROM t', ['"  x  "'], true],
    ["postgresql", "SELECT 1 AS café, 2 AS a\u00b7b", ["café", "a\u00b7b"], true],
    ["postgresql", "SELECT 1 /* a /* b */  c  */ FROM t", ["/* a /* b */  c  */"], true],
    ["postgresql", "SELECT 1.5e-3 AS n FROM t WHERE tags @> ARRAY['x']", ["1.5e-3", "@>"], true],
    // A line comment ends where its line does: a layout would join the next token to it.
    ["postgresql", "SELECT a -- c\n, b FROM t", ["-- c\n"], false],
    ["postgresql", "SELECT (1 -- c\n)", ["-- c\n"], false],
    // Engines read by a parser whose scanner is not loaded.
    ["mysql", "SELECT a # c  d\nFROM t", ["# c  d\n"], false],
    ["sqlserver", "SELECT N'é  x' AS n, [a  b] FROM t", ["N'é  x'", "[a  b]"], false],
    ["sqlserver", "SELECT a /* a /* b */  c  */ FROM t", ["/* a /* b */  c  */"], false],
  ] as const)("never changes what a value holds: %s %j", (databaseType, sql, values, laidOut) => {
    expect(classifyQuery(sql, databaseType).class).not.toBe("unknown");
    const layout = formatSql(sql, engineFor(databaseType).scan);
    expect(layout !== null).toBe(laidOut);
    const html = cardHtml(ready("q22", sql), databaseType, noDrafts);
    const out = (/<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(html)?.[1] ?? "")
      .replace(/<[^>]+>/g, "")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    // The card shows the layout itself, or the statement as written.
    expect(out).toBe(layout ?? sql);
    for (const value of values) expect(out).toContain(value);
  });

  // Shown as written, a read statement marks its runs of blank lines where its engine's scanner
  // proves them between tokens. Without one, a value's own runs are marked too: the known limit.
  it("marks blank lines between tokens only, where a scanner tells them from a value", () => {
    const shown = (sql: string, databaseType: string) =>
      (
        /<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(
          cardHtml(ready("q23", sql), databaseType, noDrafts),
        )?.[1] ?? ""
      ).replace(/<[^>]+>/g, "");
    // N'x' keeps this one from being laid out.
    const pg = "SELECT $$a\n\n\nb$$ AS note, N'x' AS label\n \n\t\n\nFROM t\n\n\n";
    expect(classifyQuery(pg, "postgresql").class).not.toBe("unknown");
    expect(shown(pg, "postgresql")).toBe(
      "SELECT $$a\n\n\nb$$ AS note, N'x' AS label\n[3 blank lines]\nFROM t\n[2 blank lines]\n",
    );
    expect(shown("\n\n\nSELECT N'x'", "postgresql")).toBe("[3 blank lines]\nSELECT N'x'");
    const mysql = "SELECT 'a\n\n\nb' AS note\n\n\nFROM t";
    expect(classifyQuery(mysql, "mysql").class).not.toBe("unknown");
    expect(shown(mysql, "mysql")).toBe(
      "SELECT 'a\n[2 blank lines]\nb' AS note\n[2 blank lines]\nFROM t",
    );
  });

  // SECURITY: PostgreSQL reads a no-break space as part of the name, so this deletes every row
  // under the alias "x WHERE false". The card, the confirm and the copy must not read as a filter.
  it("shows and copies a space PostgreSQL reads as part of a name", () => {
    const sql = "DELETE FROM t x\u00a0WHERE\u00a0false";
    const marked = "x[U+00A0]WHERE[U+00A0]false";
    const copied = copiedSql;
    const body = (html: string) => /<code class="sql-body"[^>]*>([\s\S]*?)<\/code>/.exec(html)?.[1];
    const text = (html: string) => html.replace(/<[^>]+>/g, "");
    const modal = { tone: "destructive", heading: "", body: "", confirmLabel: "" } as const;

    const card = cardHtml(ready("q22", sql), "postgresql", noDrafts, "destructive");
    const confirm = confirmHtml({ ...modal, sql, databaseType: "postgresql", onConfirm: () => {} });
    const unread = confirmHtml({ ...modal, sql, verbatim: true, onConfirm: () => {} });
    for (const html of [card, confirm, unread]) {
      expect(text(body(html) ?? "")).toContain(marked);
      // Not coloured as the keyword PostgreSQL never reads there.
      expect(body(html)).not.toMatch(/<span class="kw">WHERE/);
      // Copy SQL takes the statement exactly as it runs: the markers are for reading only.
      expect(copied(html)).toBe(sql);
      expect(body(html)).not.toContain("\u00a0");
    }
    expect(text(sqlBody(sql, false, "postgresql"))).toContain(marked);
    expect(text(sqlBody(sql, true, "postgresql"))).toBe(`DELETE FROM t ${marked}`);

    // Another space, a tag character and a zero-width one, between tokens and inside a value.
    const more = "SELECT a\u3000FROM t WHERE b = 'x\u{e0041}\u200b'";
    for (const verbatim of [false, true]) {
      const shown = text(sqlBody(more, verbatim, "postgresql"));
      expect(shown).toContain("a[U+3000]FROM");
      expect(shown).toContain("'x[U+E0041][U+200B]'");
    }

    // Shown as written through PostgreSQL's scanner: a value keeps its own blank lines, a gap
    // between tokens shows its run as one marked line, and a vertical tab in a gap its marker.
    const both = "SELECT 'x\u200b\n\n\n\ny' AS v\n\n\n\nFROM t\vWHERE true";
    expect(text(sqlBody(both, false, "postgresql"))).toBe(
      "SELECT 'x[U+200B]\n\n\n\ny' AS v\n[3 blank lines]\nFROM t[U+000B]WHERE true",
    );

    // A visible character beyond ASCII is part of the name too: no keyword is coloured in it.
    const dotted = "SELECT ssn FROM users u·WHERE·false";
    for (const engine of ["postgresql", "mysql"]) {
      const html = cardHtml(ready("q24", dotted), engine, noDrafts);
      expect(body(html), engine).not.toMatch(/<span class="kw">WHERE/);
      expect(text(body(html) ?? ""), engine).toContain("u·WHERE·false");
    }
  });

  // A name read from the SQL shows its hidden characters as the SQL block does.
  it("marks a hidden character in every name it shows", () => {
    const card = cardHtml(ready("q23", 'DELETE FROM "inv\u00a0oices"'), "postgresql", noDrafts);
    expect(card).toContain('<th scope="row" class="nm">inv[U+00A0]oices</th>');
    const legend = sensitiveLegend(
      { tables: [], pii: ["e\u200bmail"], client: [], complete: true },
      "q23",
    );
    expect(legend).toContain('role="tooltip">e[U+200B]mail</span>');
    const note = loadInner(
      {
        id: "q23",
        result: {
          lines: [["DELETE without WHERE removes every row of ", { code: "inv\u00a0oices" }]],
          notes: [],
          estimates: [],
          heavy: true,
          complete: true,
        },
      },
      true,
    );
    expect(note).toContain('<code class="name">inv[U+00A0]oices</code>');
    expect(runSentence({ op: "DELETE", tables: ["inv\u00a0oices"] }, "db", true)).toContain(
      '<code class="name">inv[U+00A0]oices</code>',
    );
  });

  // An HTML attribute cannot carry every character: its parser turns U+0000 into U+FFFD and a CR
  // into LF. Copy SQL still hands over the statement exactly as it runs.
  it("copies any statement exactly, U+0000 included", () => {
    const odd = String.fromCodePoint(0x0, 0xa0, 0x202e) + String.fromCharCode(0xd800);
    const sql = `SELECT '${odd}', 'a\r\nb\rc', "&<>", '</code>&quot;' FROM t`;
    const html = sqlBlockHtml(sql, false, "postgresql");
    const attr = /data-copy-sql="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(attr.includes("\u0000") || attr.includes("\r")).toBe(false);
    expect(copiedSql(html)).toBe(sql);
  });

  // Only this rule draws a lone CR's line break: without it, a DROP after one would sit on the
  // comment's line.
  it("keeps the style that draws a lone CR's line break", () => {
    const css = readFileSync(new URL("../../../ui/src/style.css", import.meta.url), "utf8");
    expect(css).toMatch(/\n\.sql \.cr::after \{\n {2}content: "\\A";\n\}/);
  });
});

describe("render/queue running row", () => {
  const noDrafts = new Map<string, string>();
  const base: Card = {
    id: "req_0123456789ab",
    sql: "SELECT 1",
    createdAt: T - 60_000,
    expiresAt: T + 90_000,
    leaseId: "l",
    leaseExpiresAt: T + 90_000,
    sessionId: "s1",
    session: null,
    state: "executing",
  };
  const tagged: RunState = {
    startedAt: T - 4_000,
    limitMs: 0,
    engine: "postgresql",
    tag: "/* gatekeeper req_0123456789ab a1b2c3d4e5f6 */",
    ended: false,
  };
  const card = (run: Partial<RunState>, state: Card["state"] = "executing"): Card => ({
    ...base,
    state,
    run: { ...tagged, ...run },
  });

  it("shows a live Stop in Approve's place with the elapsed clock, and no expiry clock", () => {
    const html = cardHtml(card({}), "postgresql", noDrafts);
    expect(html).toContain('class="card  running"');
    expect(html).toContain(
      '<button class="btn stop" type="button" data-stop="req_0123456789ab"><span class="sq" aria-hidden="true"></span>Stop</button>',
    );
    expect(html).toContain('<span class="clock run-clock">0:04</span>');
    expect(html).not.toContain('class="lease');
    expect(html).not.toContain("btn approve");
  });

  it("reads as long from 45 s", () => {
    expect(cardHtml(card({ startedAt: T - 44_000 }), "postgresql", noDrafts)).not.toContain(
      "running long",
    );
    expect(cardHtml(card({ startedAt: T - 45_000 }), "postgresql", noDrafts)).toContain(
      'class="card  running long"',
    );
  });

  it("counts down to the auto-stop until a stop is requested", () => {
    const limited = runningActions("q", { ...tagged, limitMs: 300_000, startedAt: T - 192_000 });
    expect(limited).toContain('Auto-stop in<span class="clock autostop-clock">1:48</span>');
    const requested = runningActions("q", {
      ...tagged,
      limitMs: 300_000,
      stop: { by: "operator", atMs: 1, state: "pending", inFlight: true, attempts: 1 },
    });
    expect(requested).not.toContain("Auto-stop in");
    expect(requested).toContain(
      'disabled><span class="sq" aria-hidden="true"></span>Stopping&hellip;',
    );
  });

  it("disables Stop with the standard warning where it is unavailable", () => {
    const html = runningActions("q", {
      startedAt: T,
      limitMs: 300_000,
      unavailable: "PostgreSQL or MySQL is required to stop a query.",
      ended: false,
    });
    expect(html).toContain('data-stop="q" disabled>');
    expect(html).toContain('<span class="approve-pop warn" role="tooltip">');
    expect(html).toContain("PostgreSQL or MySQL is required to stop a query.</span>");
    expect(html).not.toContain("Auto-stop in");
  });

  it("shows a failed stop as an error note with the database's raw text", () => {
    const html = runningActions("q", {
      ...tagged,
      stop: {
        by: "operator",
        atMs: 1,
        state: "idle",
        inFlight: false,
        attempts: 1,
        error: "permission <denied>",
      },
    });
    expect(html).toContain('data-stop="q"><span');
    expect(html).toContain('<div class="cs-unparsed stop-error" role="status">');
    expect(html).toContain("<span>Stop could not be confirmed.</span>");
    expect(html).toContain('<span class="stop-raw">permission &lt;denied&gt;</span>');
    const byLimit = runningActions("q", {
      ...tagged,
      stop: { by: "limit", atMs: 1, state: "idle", inFlight: false, attempts: 1, error: "x" },
    });
    expect(byLimit).toContain("<span>Auto-stop could not be confirmed.</span>");
  });

  it("names the other transient states in the UI face", () => {
    const html = cardHtml({ ...base, state: "approving" }, "postgresql", noDrafts);
    expect(html).toContain('<span class="busy"><span class="spin"></span>Approving&hellip;</span>');
    expect(html).not.toContain('class="lease');
  });
});

describe("the pending card's order", () => {
  it("puts the analysis note above the SQL and Auto mode's note between the SQL and the bar", () => {
    const base = {
      id: "q_o",
      createdAt: T - 1000,
      expiresAt: T + 90_000,
      leaseId: "l",
      leaseExpiresAt: T + 90_000,
      sessionId: "s1",
      session,
      state: "ready" as const,
    };
    const unparsed = cardHtml(
      { ...base, sql: "SELECT regexp_replace(code, 'a\\'b', '', 'g') FROM audit.parts" },
      "postgresql",
      new Map(),
    );
    expect(unparsed.indexOf("cannot read this statement")).toBeLessThan(
      unparsed.indexOf('<pre class="sql">'),
    );
    const held = cardHtml(
      {
        ...base,
        sql: "SELECT 1",
        autoStatus: "Needs review: Evaluation timed out. Approve manually",
      },
      "postgresql",
      new Map(),
    );
    const sql = held.indexOf('<pre class="sql">');
    const note = held.indexOf("Held on this machine before evaluation");
    expect(sql).toBeLessThan(note);
    expect(note).toBeLessThan(held.indexOf('<div class="dbar">'));
  });

  it("lists a read's tables from the column analysis once it lands", () => {
    const html = accessMatrix("SELECT * FROM v", "postgresql", "read", {
      tables: ["public.orders"],
      pii: [],
      client: [],
      complete: true,
    });
    expect(html).toContain('<th scope="row" class="nm">public.orders</th>');
    expect(accessMatrix("SELECT 1", "postgresql", "read", null)).toBe("");
  });
});

describe("sensitive names the SQL does not spell out", () => {
  it("lists a column a SELECT * expands to under its category in the legend", () => {
    const html = cardHtml(
      {
        id: "q_s",
        sql: "SELECT * FROM public.users",
        createdAt: T - 1000,
        expiresAt: T + 90_000,
        leaseId: "l",
        leaseExpiresAt: T + 90_000,
        sessionId: "s1",
        session,
        state: "ready",
        schema: { tables: ["public.users"], pii: ["email"], client: [], complete: true },
      },
      "postgresql",
      new Map(),
    );
    expect(html).toContain('<span class="lg-pop" id="lg-pii-q_s" role="tooltip">email</span>');
  });
});

describe("sensitiveLegend", () => {
  it("heads the flags with the limit when part of the output could not be traced", () => {
    const html = sensitiveLegend({ tables: [], pii: ["email"], client: [], complete: false }, "q");
    expect(html.indexOf(UNTRACED_NOTE)).toBeGreaterThan(-1);
    expect(html.indexOf(UNTRACED_NOTE)).toBeLessThan(html.indexOf('class="lg pii"'));
    expect(html).toContain('<div class="cs-unparsed">');
  });

  it("says the limit even with nothing flagged, and nothing at all for a traced clean output", () => {
    const untraced = { tables: [], pii: [], client: [], complete: false };
    expect(sensitiveLegend(untraced, "q")).toContain(UNTRACED_NOTE);
    expect(sensitiveLegend({ ...untraced, complete: true }, "q")).toBe("");
    expect(sensitiveLegend(null, "q")).toBe("");
  });
});

describe("popX", () => {
  it("opens from the entry's own left edge when the names fit", () => {
    expect(popX(120, 400, 150)).toBe(120);
  });

  it("slides left only as far as the legend's right edge requires", () => {
    expect(popX(300, 400, 150)).toBe(250);
  });

  it("starts at the legend's left edge when the names are wider than the legend", () => {
    expect(popX(120, 300, 360)).toBe(0);
    expect(popX(-4, 400, 150)).toBe(0);
  });
});

describe("paintLegend", () => {
  // A fake host that holds one entry per painted aria-describedby and records what took focus.
  function fakeHost() {
    const focused: string[] = [];
    type Entry = { getAttribute: () => string; focus: () => void };
    let entries: Entry[] = [];
    const doc = { activeElement: null as unknown };
    const el = {
      ownerDocument: doc,
      set innerHTML(html: string) {
        entries = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map(([, id]) => ({
          getAttribute: () => id,
          focus: () => focused.push(id),
        }));
      },
      contains: (n: unknown) => entries.includes(n as Entry),
      querySelector: (s: string) =>
        s === ".lg"
          ? (entries[0] ?? null)
          : (entries.find((e) => s === `[aria-describedby="${e.getAttribute()}"]`) ?? null),
    };
    return { el: el as unknown as HTMLElement, doc, focused, entry: (i: number) => entries[i] };
  }
  const both = { tables: [], pii: ["email"], client: ["company_name"], complete: true };

  afterAll(() => vi.unstubAllGlobals());

  it("keeps a focused entry on its category across a repaint, else on the first one left", () => {
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    const h = fakeHost();
    paintLegend(h.el, both, "q1");
    h.doc.activeElement = h.entry(1);
    paintLegend(h.el, both, "q1");
    expect(h.focused).toEqual(["lg-client-q1"]);
    h.doc.activeElement = h.entry(0);
    paintLegend(h.el, { ...both, pii: [] }, "q1");
    expect(h.focused).toEqual(["lg-client-q1", "lg-client-q1"]);
  });

  it("leaves the focus alone when it is elsewhere", () => {
    const h = fakeHost();
    paintLegend(h.el, both, "q1");
    h.doc.activeElement = {};
    paintLegend(h.el, both, "q1");
    expect(h.focused).toEqual([]);
  });
});

describe("the heavy query on the pending card", () => {
  const big = { code: "big", ref: "public.big" };
  const heavy = (over: Partial<LoadResult> = {}): LoadResult => ({
    lines: [["Reads every row of ", big, " without a ", { code: "WHERE", kw: true }, " clause"]],
    notes: [["daily", " is a view with no row estimate"]],
    estimates: [{ table: "big", ref: "public.big", rows: 41_213_877 }],
    heavy: true,
    complete: false,
    ...over,
  });
  const base = {
    createdAt: T - 1000,
    expiresAt: T + 90_000,
    leaseId: "l",
    leaseExpiresAt: T + 90_000,
    sessionId: "s1",
    session,
    state: "ready" as const,
  };

  it("adds a neutral badge after the class badge, never instead of it", () => {
    const read = cardHtml(
      { ...base, id: "q_r", sql: "SELECT * FROM public.big", loadResult: heavy() },
      "postgresql",
      new Map(),
    );
    expect(read).toMatch(
      /<div class="top">\s*<span class="heavy-slot" id="hb-q_r"><span class="risk-badge heavy">/,
    );
    const write = cardHtml(
      { ...base, id: "q_w", sql: "UPDATE public.big SET a = 1", loadResult: heavy() },
      "postgresql",
      new Map(),
      "write",
    );
    expect(write.indexOf("risk-badge write")).toBeLessThan(write.indexOf("risk-badge heavy"));
    const light = cardHtml({ ...base, id: "q_l", sql: "SELECT 1" }, "postgresql", new Map());
    expect(light).toContain('<span class="heavy-slot" id="hb-q_l"></span>');
    expect(light).toContain('<div class="card-load" id="cl-q_l"></div>');
  });

  it("states each finding as a sentence above the SQL, without the notes", () => {
    const html = loadInner({ id: "q", result: heavy() }, true);
    expect(html).toContain(
      '<p>Reads every row of <code class="name">big</code> without a <code class="kw">WHERE</code> clause.</p>',
    );
    expect(html).not.toContain("daily");
    expect(html).not.toContain("Heavy query");
    expect(loadInner({ id: "q", result: undefined }, true)).toBe("");
    expect(loadInner({ id: "q", result: heavy({ lines: [], heavy: false }) }, true)).toBe("");
  });

  it("makes several findings separate points, with no glyph of its own", () => {
    const html = loadInner(
      {
        id: "q",
        result: heavy({
          lines: [
            [
              "Missing join condition pairs every row of ",
              { code: "a" },
              " with every row of ",
              { code: "i" },
            ],
            ["Filter on ", { code: "code" }, " uses no index"],
          ],
        }),
      },
      true,
    );
    expect(html).toBe(
      '<div class="cs-heavy" role="status"><ul><li>Missing join condition pairs every row of <code class="name">a</code> with every row of <code class="name">i</code>.</li><li>Filter on <code class="name">code</code> uses no index.</li></ul></div>',
    );
  });

  it("opens a table's estimate on its name in the matrix, only for the relation it belongs to", () => {
    const result = heavy({
      estimates: [
        { table: "orders", ref: "public.orders", rows: 3_120_544 },
        { table: "orders", ref: "audit.orders", rows: 0 },
      ],
    });
    const html = accessMatrix(
      "SELECT * FROM public.orders o JOIN audit.orders a ON a.id = o.id JOIN public.items i ON i.id = o.id",
      "postgresql",
      "read",
      null,
      { id: "q", result },
    );
    expect(html).toContain(
      '<span class="est-tip" tabindex="0" data-ref="public.orders" aria-describedby="est-q-0">public.orders<span class="est-pop" id="est-q-0" role="tooltip">Estimated table rows <b>~3.1M</b></span></span>',
    );
    // A recorded zero is a count, not an unknown.
    expect(html).toContain(
      'data-ref="audit.orders" aria-describedby="est-q-1">audit.orders<span class="est-pop" id="est-q-1" role="tooltip">Estimated table rows <b>0</b>',
    );
    // No estimate, nothing to open.
    expect(html).toContain('<th scope="row" class="nm">public.items</th>');
  });

  it("attaches no estimate when two relations are written alike", () => {
    const result = heavy({
      estimates: [
        { table: "a.b", ref: "a.b", rows: 10 },
        { table: "b", ref: "a.b", rows: 20 },
      ],
    });
    expect(
      accessMatrix("SELECT * FROM a.b", "postgresql", "read", null, { id: "q", result }),
    ).not.toContain("est-tip");
  });

  it("puts the estimate on the table's name in the reason when the card has no matrix", () => {
    const view = { id: "q<1>", result: heavy() };
    const bare = loadInner(view, false);
    expect(bare).toContain(
      '<span class="est-tip" tabindex="0" data-ref="public.big" aria-describedby="estr-q<1>-0"><code class="name">big</code>',
    );
    expect(loadInner(view, true)).not.toContain("est-tip");
    // A name without a reference (an alias, a column) never carries an estimate.
    const alias = loadInner(
      { id: "q", result: heavy({ lines: [["Filter on ", { code: "big" }, " uses no index"]] }) },
      false,
    );
    expect(alias).not.toContain("est-tip");
  });
});
