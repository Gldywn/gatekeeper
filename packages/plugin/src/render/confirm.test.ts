import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyQuery } from "../../../sql/src/classify";
import { statementReceipt } from "../../../sql/src/inspect";
import { cardHtml, UNTRACED_NOTE } from "../../../ui/src/render/queue";
import { takeOver } from "../modal";
import { ConfirmModal, type ConfirmSpec, confirmHtml, runSentence } from "./confirm";

const schema = {
  tables: ["audit.users"],
  pii: ["email"],
  client: ["company_name"],
  complete: true,
};

const spec: ConfirmSpec = {
  tone: "destructive",
  heading: "Run this destructive statement?",
  body: "This deletes data on the live database the moment you confirm.",
  sql: "DELETE FROM audit.users WHERE email = 'jane@acme.io'",
  schema,
  databaseType: "postgresql",
  confirmLabel: "Run destructive",
  onConfirm: () => {},
};

describe("render/confirm", () => {
  it("recalls the statement in the queue card's own SQL block", () => {
    const html = confirmHtml(spec);
    // Same shell as the card: the corner frame, the copy button, the highlighted body.
    expect(html).toContain('<pre class="sql confirm-sql">');
    expect(html).toContain('<code class="sql-body" dir="ltr">');
    expect(html).toContain(
      '<button class="copy-sql" type="button" data-copy-sql="&quot;DELETE FROM audit.users WHERE email = \'jane@acme.io\'&quot;" aria-label="Copy SQL">',
    );
    // Same marks as the card; the value the agent wrote stays an ordinary literal.
    expect(html).toContain('<span class="kw">DELETE</span>');
    expect(html).toContain('<span class="pii-col" title="Possible PII">email</span>');
    expect(html).toContain("<span class=\"st\">'jane@acme.io'</span>");
    // The tone reaches the card, which is what turns the frame red on a destructive.
    expect(html).toContain(
      '<div class="detail-card confirm-card destructive with-sql" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">',
    );
  });

  it("carries the card's legend above the SQL, the untraced-output line included", () => {
    const html = confirmHtml(spec);
    expect(html).toContain('<div class="cs-legend confirm-legend">');
    expect(html).toContain('aria-describedby="lg-pii-confirm"');
    expect(html.indexOf("confirm-legend")).toBeLessThan(html.indexOf('<pre class="sql'));
    expect(html).not.toContain(UNTRACED_NOTE);
    const untraced = confirmHtml({
      ...spec,
      schema: { ...schema, pii: [], client: [], complete: false },
    });
    expect(untraced).toContain(UNTRACED_NOTE);
    expect(untraced).not.toContain('class="lg ');
    const partial = confirmHtml({ ...spec, schema: { ...schema, complete: false } });
    expect(partial).toContain(UNTRACED_NOTE);
    expect(partial).toContain('aria-describedby="lg-pii-confirm"');
    expect(confirmHtml({ ...spec, schema: { ...schema, pii: [], client: [] } })).not.toContain(
      "confirm-legend",
    );
  });

  it("renders the same body as the card it confirms", () => {
    const card = cardHtml(
      {
        id: "q_1",
        sql: spec.sql!,
        state: "ready",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 60_000,
        leaseId: "l1",
        sessionId: "s1",
        session: null,
        schema,
      },
      "postgresql",
      new Map(),
      "destructive",
    );
    const body = (html: string) =>
      html.slice(html.indexOf("sql-body"), html.indexOf("</code></pre>"));
    expect(body(confirmHtml(spec))).toContain(body(card).slice(body(card).indexOf("<span")));
  });

  it("escapes a statement that carries markup or quotes, in the block and in the copy", () => {
    const html = confirmHtml({
      ...spec,
      schema: undefined,
      sql: `SELECT '<script>alert("x")</script>' FROM audit.users`,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot;x&quot;");
  });

  it("keeps the challenge, the locked confirm and the plain modal without SQL", () => {
    const armed = confirmHtml({
      ...spec,
      challenge: { label: "Type the database name", expected: "prod", placeholder: "prod" },
    });
    expect(armed).toContain("data-confirm-input");
    expect(armed).toContain("data-confirm-go disabled");

    const plain = confirmHtml({ ...spec, sql: undefined, schema: undefined });
    expect(plain).not.toContain('class="sql confirm-sql"');
    expect(plain).not.toContain("data-copy-sql");
    // Copying is not an action of the dialog: it carries no confirm or cancel hook.
    expect(confirmHtml(spec)).not.toContain('data-copy-sql="" data-confirm');
  });
});

describe("runSentence", () => {
  const insert = "INSERT INTO firms (id, n) VALUES (1, 'A')";
  const say = (sql: string, engine = "postgresql") =>
    runSentence(statementReceipt(sql, engine), "<db>", false);

  it.each(["postgresql", "mysql", "mariadb", "sqlite"])(
    "adds rows for a plain %s INSERT",
    (engine) => {
      expect(say(insert, engine)).toContain("It adds rows to");
    },
  );

  it.each([
    [
      "postgresql",
      "INSERT INTO firms (id, n) VALUES (1, $$'$$) ON CONFLICT (id) DO UPDATE SET n = 'B'",
    ],
    ["mysql", `${insert} # customer's name\nON DUPLICATE KEY UPDATE n = 'B'`],
    ["mariadb", `${insert} ON DUPLICATE KEY UPDATE n = 'B'`],
    ["mysql", "REPLACE INTO firms (id) VALUES (1)"],
    ["mariadb", "REPLACE INTO firms (id) VALUES (1)"],
    ["sqlite", "insert or replace into firms (id) values (1)"],
    ["sqlite", "REPLACE INTO firms (id) VALUES (1)"],
    ["redshift", `${insert} ON CONFLICT (id) DO UPDATE SET n = 'B'`],
  ])("adds or changes rows for %s %s", (engine, sql) => {
    const receipt = statementReceipt(sql, engine);
    expect(receipt?.upsert).toBe(true);
    expect(runSentence(receipt, "<db>", false)).toContain(
      'It adds or changes rows of <code class="name">firms</code>',
    );
  });

  it("keeps the unread confirmation for SQLite ON CONFLICT", () => {
    // node-sql-parser's SQLite grammar rejects ON CONFLICT.
    const sql = `${insert} ON CONFLICT (id) DO UPDATE SET n = 'B'`;
    expect(classifyQuery(sql, "sqlite").class).toBe("unknown");
    const receipt = statementReceipt(sql, "sqlite");
    expect(receipt).toBeNull();
    expect(runSentence(receipt, "<db>", true)).toBe("It runs on <db>, once, when you confirm.");
  });

  it("uses the upsert wording when a plain INSERT is uncertain", () => {
    const sql = "INSERT INTO firms (n) VALUES ('it\\'s')";
    expect(say(sql, "mysql")).toContain("It adds or changes rows of");
    expect(say(insert, "redshift")).toContain("It adds or changes rows of");
    expect(say(`${sql} ON DUPLICATE KEY UPDATE n = 'B'`, "mysql")).toContain(
      "It adds or changes rows of",
    );
  });

  it("keeps the fallback when the engine sees an update outside the parsed value", () => {
    const sql =
      "INSERT INTO firms (id, n) VALUES (1, 'a\\') ON CONFLICT (id) DO UPDATE SET n = 7 --')";
    expect(say(sql, "sqlite")).toContain("It adds or changes rows of");
  });

  it("says what the statement does to which table on which database", () => {
    expect(runSentence({ op: "UPDATE", tables: ["billing.invoices"] }, "<db>", false)).toBe(
      'It changes rows of <code class="name">billing.invoices</code> on <db>, once, when you confirm.',
    );
    expect(runSentence({ op: "DELETE", tables: ["a<b"] }, "<db>", true)).toBe(
      'It removes rows from <code class="name">a&lt;b</code> on <db>, once, when you confirm.',
    );
    expect(runSentence(null, "<db>", false)).toBe(
      "It changes data on <db>, once, when you confirm.",
    );
  });

  it("distinguishes an update from ignored conflicts and quoted text", () => {
    expect(say("INSERT INTO firms (id) SELECT id FROM staging FOR UPDATE", "mysql")).toContain(
      "It adds rows to",
    );
    expect(say(`${insert} ON CONFLICT DO NOTHING`)).toContain("It adds rows to");
    expect(say("INSERT OR IGNORE INTO firms (id) VALUES (1)", "sqlite")).toContain(
      "It adds rows to",
    );
    expect(say(`${insert} ON /* policy */ CONFLICT (id) DO -- x\n UPDATE SET id = 2`)).toContain(
      "It adds or changes rows of",
    );
    expect(say("INSERT INTO firms (n) VALUES ('on conflict do update')")).toContain(
      "It adds rows to",
    );
    expect(say("INSERT INTO t (a) SELECT x FROM u·ON·CONFLICT·DO·UPDATE")).toContain(
      "It adds rows to",
    );
    expect(say("INSERT INTO target SELECT x$on, conflict, x$do, update FROM source")).toContain(
      "It adds rows to",
    );
    expect(say("INSERT INTO target SELECT a FROM s ON CONFLICT (a) DO UPDATE SET a = 1")).toContain(
      "It adds or changes rows of",
    );
    for (const sep of ["\u2028", "\u2029"]) {
      expect(
        say(`INSERT INTO firms (a${sep}b) VALUES (1) ON CONFLICT (a${sep}b) DO UPDATE SET n = 2`),
      ).toContain("It adds or changes rows of");
    }
  });

  it("puts the sentence and the tables in place of the body, before the SQL", () => {
    const html = confirmHtml({
      tone: "write",
      heading: "Run this UPDATE?",
      body: "",
      facts: { sentence: "It changes rows.", matrix: '<table class="mx"></table>' },
      sql: "UPDATE t SET a = 1",
      confirmLabel: "Run UPDATE",
      onConfirm: () => {},
    });
    expect(html).toContain('<p class="confirm-text">It changes rows.</p>');
    expect(html.indexOf('class="confirm-mx"')).toBeLessThan(
      html.indexOf('class="sql confirm-sql"'),
    );
  });
});

describe("ConfirmModal", () => {
  it("closes a run confirm once its request stops waiting, and only for that request", () => {
    const panel = { innerHTML: "", hidden: true, querySelector: () => ({ focus: vi.fn() }) };
    const modal = new ConfirmModal({
      addEventListener: vi.fn(),
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const onConfirm = vi.fn();
    modal.open({
      tone: "write",
      heading: "Run?",
      body: "",
      confirmLabel: "Run",
      requestId: "a",
      onConfirm,
    });
    modal.dismissFor("b");
    expect(modal.isOpen).toBe(true);
    modal.dismissFor("a");
    expect(modal.isOpen).toBe(false);
    expect(panel.hidden).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps the confirm on screen when another approval tries to open over it", () => {
    const panel = { innerHTML: "", hidden: true, querySelector: () => ({ focus: vi.fn() }) };
    const on: Record<string, (e: unknown) => void> = {};
    const modal = new ConfirmModal({
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        on[type] = fn;
      },
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const first = vi.fn();
    const second = vi.fn();
    const base = { tone: "unknown", heading: "Run this statement?", body: "", verbatim: true };
    const run = { ...base, confirmLabel: "Run statement" } as const;
    modal.open({ ...run, requestId: "a", sql: "SELECT first_col", onConfirm: first });
    const shown = panel.innerHTML;
    modal.open({ ...run, requestId: "b", sql: "SELECT second_col", onConfirm: second });
    expect(panel.innerHTML).toBe(shown);
    on.click({
      target: { closest: (s: string) => (s === "#confirm" ? panel : s === "[data-confirm-go]") },
    });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    // Once it closes, the next one opens.
    modal.open({ ...run, requestId: "b", sql: "SELECT second_col", onConfirm: second });
    expect(modal.isOpen).toBe(true);
    expect(panel.innerHTML).toContain("second_col");
  });

  it("opens a run confirm on Cancel, and any other on its action", () => {
    const focused: string[] = [];
    const panel = {
      innerHTML: "",
      hidden: true,
      scrollTop: 40,
      querySelector: (s: string) => ({ focus: () => focused.push(s) }),
    };
    const modal = new ConfirmModal({
      addEventListener: vi.fn(),
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const base = {
      tone: "write",
      heading: "h",
      body: "",
      confirmLabel: "Go",
      onConfirm: vi.fn(),
    } as const;
    modal.open({ ...base, requestId: "a", sql: "UPDATE t SET a = 1" });
    modal.cancel();
    modal.open(base);
    modal.cancel();
    // A statement no parser read opens at the top of the dialog, not on a button under it.
    modal.open({ ...base, requestId: "b", sql: "SELECT 1", verbatim: true });
    expect(focused).toEqual(["[data-confirm-cancel]", "[data-confirm-go]", '[role="dialog"]']);
    expect(panel.scrollTop).toBe(0);
  });

  // The typed name is what arms Destructive mode.
  it("confirms only on the typed name, by Enter or the button, once, never on a blank target", () => {
    const input = { value: "", focus: vi.fn() };
    const go = { disabled: true };
    const panel = {
      innerHTML: "",
      hidden: true,
      querySelector: (s: string) => (s === "[data-confirm-go]" ? go : input),
    };
    const on: Record<string, (e: unknown) => void> = {};
    const modal = new ConfirmModal({
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        on[type] = fn;
      },
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const onConfirm = vi.fn();
    const open = (expected: string) =>
      modal.open({
        tone: "destructive",
        heading: "h",
        body: "",
        confirmLabel: "Run",
        sql: "SELECT 1",
        challenge: { label: "l", expected, placeholder: "p" },
        onConfirm,
      });
    const enter = { key: "Enter", target: { closest: () => input }, preventDefault: vi.fn() };
    const click = {
      target: {
        closest: (s: string) => (s === "#confirm" ? panel : s === "[data-confirm-go]" ? go : null),
      },
    };
    open(" prod ");
    for (const typed of ["", "   ", "pro", "prod2"]) {
      input.value = typed;
      on.keydown(enter);
      on.click(click);
    }
    expect(onConfirm).not.toHaveBeenCalled();
    input.value = "prod";
    // The Enter that commits an input method's text already matching is not a confirmation.
    on.keydown({ ...enter, isComposing: true });
    expect(onConfirm).not.toHaveBeenCalled();
    on.keydown(enter);
    on.keydown(enter);
    on.click(click);
    expect(onConfirm).toHaveBeenCalledOnce();
    // Typing unlocks the button, which then confirms on its own.
    open("prod");
    go.disabled = true;
    input.value = "prod";
    on.input({ target: { closest: () => input } });
    expect(go.disabled).toBe(false);
    on.click(click);
    expect(onConfirm).toHaveBeenCalledTimes(2);
    open("");
    input.value = "";
    on.keydown(enter);
    on.click(click);
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(modal.isOpen).toBe(true);
  });

  // Enter picks a mode on its keydown; held, it repeats onto the confirm's focused action.
  it("lets no repeated Enter act on an open confirm", () => {
    const on: Record<string, (e: unknown) => void> = {};
    const panel = { innerHTML: "", hidden: true, querySelector: () => ({ focus: vi.fn() }) };
    const modal = new ConfirmModal({
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        on[type] = fn;
      },
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const repeat = {
      key: "Enter",
      repeat: true,
      target: { closest: () => null },
      preventDefault: vi.fn(),
    };
    on.keydown(repeat);
    expect(repeat.preventDefault).not.toHaveBeenCalled();
    modal.open({
      tone: "write",
      heading: "Enable Write Mode",
      body: "",
      confirmLabel: "Enable Write Mode",
      onConfirm: vi.fn(),
    });
    on.keydown(repeat);
    expect(repeat.preventDefault).toHaveBeenCalledOnce();
    const press = { ...repeat, repeat: false, preventDefault: vi.fn() };
    on.keydown(press);
    expect(press.preventDefault).not.toHaveBeenCalled();
  });
});

describe("takeOver", () => {
  it("makes the rest inert, spares an overlay already inert, and returns the focus", () => {
    const opener = { isConnected: true, getClientRects: () => [{}], focus: vi.fn() } as {
      isConnected: boolean;
      getClientRects: () => object[];
      focus: ReturnType<typeof vi.fn>;
      ownerDocument?: unknown;
    };
    const doc = { activeElement: opener, body: {} };
    opener.ownerDocument = doc;
    const inbox = { inert: false };
    const settings = { inert: true };
    const confirm = { inert: false, hidden: true };
    const overlay = { ownerDocument: doc, parentElement: { children: [] as object[] } };
    overlay.parentElement.children.push(inbox, overlay, settings, confirm);
    const gear = { focus: vi.fn() };
    const release = takeOver(
      overlay as unknown as HTMLElement,
      () => gear as unknown as HTMLElement,
    );
    expect(inbox.inert).toBe(true);
    // A closed overlay stays live, so a confirm can still open over this one.
    expect(confirm.inert).toBe(false);
    release();
    expect(inbox.inert).toBe(false);
    expect(settings.inert).toBe(true);
    expect(opener.focus).toHaveBeenCalledOnce();
    // The opener gone by then (a button its own rebuild replaced): the fallback takes the focus.
    opener.isConnected = false;
    takeOver(overlay as unknown as HTMLElement, () => gear as unknown as HTMLElement)();
    expect(gear.focus).toHaveBeenCalledOnce();
    // Torn down under a new view: the page comes back, the focus is that view's to place.
    opener.isConnected = true;
    takeOver(overlay as unknown as HTMLElement, () => gear as unknown as HTMLElement)(false);
    expect(inbox.inert).toBe(false);
    expect(opener.focus).toHaveBeenCalledOnce();
    expect(gear.focus).toHaveBeenCalledOnce();
  });
});

describe("the run confirm's capped SQL", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("frames a parsed statement with its hint and its held-Run note, and leaves an unread one bare", () => {
    const html = confirmHtml({ ...spec, requestId: "a" });
    expect(html).toContain('<div class="sql-frame" data-sql-frame><pre class="sql confirm-sql">');
    expect(html).toMatch(
      /<span class="sql-more" aria-hidden="true"><svg[\s\S]*<\/svg>More below<\/span><\/div>/,
    );
    expect(html).toContain('<p class="nb-msg confirm-gate" id="confirmGate" hidden><svg');
    expect(html).toContain("<span>Scroll to the end of the statement to run it.</span></p>");
    // Cancel and Run in one group: a narrow row breaks before both, never between them.
    expect(html).toMatch(
      /<\/p>\s*<span class="confirm-buttons">\s*<button class="confirm-cancel"[\s\S]*?<button class="confirm-go[^>]*>[^<]*<\/button>\s*<\/span>\s*<\/div>/,
    );
    const unread = confirmHtml({ ...spec, verbatim: true });
    expect(unread).not.toContain("sql-frame");
    expect(unread).not.toContain("confirmGate");
  });

  function mount(content: number, view = 300, dialogBottom = 500, rewrap = 0) {
    let resized = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(fn: () => void) {
          resized = fn;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    vi.stubGlobal("getComputedStyle", () => ({
      paddingBottom: "12px",
      lineHeight: "18.6px",
      fontSize: "12px",
    }));
    const focused: string[] = [];
    const goAttrs = new Map<string, string>();
    const go = {
      disabled: false,
      setAttribute: (k: string, v: string) => goAttrs.set(k, v),
      removeAttribute: (k: string) => goAttrs.delete(k),
      focus: () => focused.push("go"),
    };
    const note = { hidden: true, style: { visibility: "" } };
    const boxAttrs = new Map<string, string>();
    // Listeners by type and capture flag, as a browser keeps them.
    const on = new Map<string, () => void>();
    const key = (type: string, opts?: boolean | AddEventListenerOptions) =>
      `${type}:${typeof opts === "boolean" ? opts : Boolean(opts?.capture)}`;
    const listen = (type: string, fn: () => void, opts?: boolean | AddEventListenerOptions) =>
      on.set(key(type, opts), fn);
    const unlisten = (type: string, fn: () => void, opts?: boolean | EventListenerOptions) => {
      if (on.get(key(type, opts)) === fn) on.delete(key(type, opts));
    };
    const rect = { bottom: dialogBottom };
    const box = {
      clientHeight: view,
      scrollHeight: content,
      scrollTop: 0,
      parentElement: { classList: { toggle: () => {} } },
      ownerDocument: {
        activeElement: null,
        defaultView: { innerHeight: 800 },
        addEventListener: (type: string, fn: () => void, opts?: AddEventListenerOptions) =>
          listen(`document ${type}`, fn, opts),
        removeEventListener: (type: string, fn: () => void, opts?: EventListenerOptions) =>
          unlisten(`document ${type}`, fn, opts),
      },
      getBoundingClientRect: () => rect,
      get tabIndex() {
        return Number(boxAttrs.get("tabindex") ?? -1);
      },
      set tabIndex(v: number) {
        boxAttrs.set("tabindex", String(v));
        this.scrollHeight += rewrap;
      },
      setAttribute: (k: string, v: string) => boxAttrs.set(k, v),
      removeAttribute: (k: string) => boxAttrs.delete(k),
      addEventListener: listen,
      removeEventListener: unlisten,
      focus: () => focused.push("box"),
    };
    const panel = {
      innerHTML: "",
      hidden: true,
      querySelector: (s: string): unknown => {
        // As in the page: the box exists only where the confirm framed a statement.
        if (s === "[data-sql-frame] > pre") {
          return panel.innerHTML.includes("data-sql-frame") ? box : null;
        }
        if (s === "#confirmGate") return panel.innerHTML.includes("confirmGate") ? note : null;
        if (s === "[data-confirm-go]") return go;
        if (s === "[data-confirm-cancel]") return { focus: () => focused.push("cancel") };
        return null;
      },
    };
    const root: Record<string, (e: unknown) => void> = {};
    const modal = new ConfirmModal({
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        root[type] = fn;
      },
      querySelector: () => panel,
    } as unknown as HTMLElement);
    const onConfirm = vi.fn();
    modal.open({ ...spec, tone: "write", requestId: "a", onConfirm });
    const run = () =>
      root.click({
        target: {
          closest: (s: string) =>
            s === "#confirm" ? panel : s === "[data-confirm-go]" ? go : null,
        },
      });
    const scrollTo = (top: number) => {
      box.scrollTop = top;
      on.get("document scroll:true")?.();
    };
    return {
      modal,
      go,
      goAttrs,
      note,
      box,
      boxAttrs,
      on,
      focused,
      run,
      scrollTo,
      onConfirm,
      disconnect,
      resize: () => resized(),
    };
  }

  it("holds Run on a statement that overflows until its end has been in view", () => {
    const m = mount(900);
    expect(m.go.disabled).toBe(true);
    expect(m.note.hidden).toBe(false);
    expect(m.goAttrs.get("aria-describedby")).toBe("confirmGate");
    expect(m.boxAttrs.get("aria-describedby")).toBe("confirmGate");
    // The reading starts in the box, where the arrows and End scroll at once.
    expect(m.focused).toEqual(["box"]);
    m.run();
    expect(m.onConfirm).not.toHaveBeenCalled();
    m.scrollTo(300);
    expect(m.go.disabled).toBe(true);
    m.scrollTo(600);
    expect(m.go.disabled).toBe(false);
    // The note keeps its room, so no button moves, however the row wrapped.
    expect(m.note.hidden).toBe(false);
    expect(m.note.style.visibility).toBe("hidden");
    expect(m.goAttrs.has("aria-describedby")).toBe(false);
    expect(m.boxAttrs.has("aria-describedby")).toBe(false);
    // Going back up to read again does not take Run away.
    m.scrollTo(0);
    expect(m.go.disabled).toBe(false);
    m.run();
    expect(m.onConfirm).toHaveBeenCalledOnce();
  });

  it("holds Run when making room for Copy wraps the last line below the box", () => {
    const m = mount(310, 300, 500, 19);
    m.run();
    expect(m.onConfirm).not.toHaveBeenCalled();
    expect(m.go.disabled).toBe(true);
    m.scrollTo(29);
    expect(m.go.disabled).toBe(false);
  });

  it("releases Run when a resize brings the whole statement into view", () => {
    const m = mount(900);
    m.box.clientHeight = 900;
    m.resize();
    expect(m.go.disabled).toBe(false);
  });

  it("holds Run on a box with no size yet, with the focus on Cancel, until it is measured", () => {
    const m = mount(0, 0);
    expect(m.go.disabled).toBe(true);
    // A box not yet measured is no tab stop: the focus goes where a fitting statement's does.
    expect(m.focused).toEqual(["cancel"]);
    m.box.clientHeight = 300;
    m.box.scrollHeight = 300;
    m.resize();
    expect(m.go.disabled).toBe(false);
  });

  it("leaves a statement that fits as it was: Run live, the focus on Cancel", () => {
    const m = mount(300);
    expect(m.go.disabled).toBe(false);
    expect(m.note.hidden).toBe(true);
    expect(m.note.style.visibility).toBe("");
    expect(m.goAttrs.size).toBe(0);
    expect(m.focused).toEqual(["cancel"]);
    m.run();
    expect(m.onConfirm).toHaveBeenCalledOnce();
  });

  it("starts the next confirm fresh once a held one closes", () => {
    const m = mount(900);
    m.modal.cancel();
    expect(m.disconnect).toHaveBeenCalledOnce();
    expect(m.on.size).toBe(0);
    // An arm confirm after it confirms at once.
    const armed = vi.fn();
    m.modal.open({ tone: "write", heading: "h", body: "", confirmLabel: "Go", onConfirm: armed });
    m.go.disabled = false;
    m.run();
    expect(armed).toHaveBeenCalledOnce();
    // And the next overflowing run confirm holds again.
    m.modal.open({ ...spec, tone: "write", requestId: "b", onConfirm: m.onConfirm });
    expect(m.go.disabled).toBe(true);
    m.run();
    expect(m.onConfirm).not.toHaveBeenCalled();
  });

  it("holds Run when only the dialog hides the last line of a box that overflows", () => {
    // 10px over its cap, within the box's own slack, but 200px of the box under the fold.
    const m = mount(310, 300, 1000);
    expect(m.go.disabled).toBe(true);
    const fits = mount(300, 300, 1000);
    expect(fits.go.disabled).toBe(false);
  });
});
