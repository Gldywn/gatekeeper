import { describe, expect, it, vi } from "vitest";
import { escapeHtml, escapeSql, previewSql, relAge, withSqlKeywords } from "./html";

describe("escapeSql", () => {
  // The HTML parser reads a raw CR as LF; the reference reaches the page as CR. Prose keeps its
  // raw CR, which the parser turns into the line break it always showed.
  it("writes every CR of the SQL as a reference", () => {
    const text = 'a\r\nb\rc\nd <&"> &#13;';
    expect(escapeSql(text)).toBe("a&#13;\nb&#13;c\nd &lt;&amp;&quot;&gt; &amp;#13;");
    expect(escapeHtml(text)).toBe("a\r\nb\rc\nd &lt;&amp;&quot;&gt; &amp;#13;");
  });
});

describe("withSqlKeywords", () => {
  it("escapes the prose, then styles whole SQL keywords only", () => {
    expect(withSqlKeywords("adds DELETE, DROP <b> & SELECTED rows in a WHERE filter")).toBe(
      'adds <code class="kw">DELETE</code>, <code class="kw">DROP</code> &lt;b&gt; &amp; SELECTED rows in a <code class="kw">WHERE</code> filter',
    );
  });
});

describe("relAge", () => {
  it("runs from seconds to days, rounded down at each step", () => {
    vi.useFakeTimers({ now: 10 * 86_400_000 });
    const ago = (s: number) => relAge(Date.now() - s * 1000);
    expect([ago(5), ago(59), ago(60), ago(3_599), ago(3_600), ago(86_399), ago(86_400)]).toEqual([
      "5s ago",
      "59s ago",
      "1m ago",
      "59m ago",
      "1h ago",
      "23h ago",
      "1d ago",
    ]);
    vi.useRealTimers();
  });
});

describe("previewSql", () => {
  // The title of an item with no intent reads as SQL too: a no-break space must not pass as one.
  it("marks hidden characters before it flattens the statement", () => {
    expect(previewSql("DELETE FROM t x\u00a0WHERE\u00a0false\n")).toBe(
      "DELETE FROM t x[U+00A0]WHERE[U+00A0]false",
    );
    expect(previewSql("SELECT *\n\tFROM  t")).toBe("SELECT * FROM t");
  });
});
