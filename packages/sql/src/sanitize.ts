// Anything the reviewer cannot see or tells from U+0020 (PostgreSQL reads a no-break space as part
// of a name), by Unicode property so no code point slips between hand-written ranges. Then what
// draws nothing or a blank with neither property (operator decision): annotation and hieroglyph
// format controls, the object replacement character, the braille, hieroglyph and notehead
// blanks, the Khitan filler.
const HIDDEN =
  /(?![ \t\n\r])[\p{Cc}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\uFFF9-\uFFFC\u{13430}-\u{13442}\u{16FE4}\u{1D159}]/gu;

export function hasHidden(text: string): boolean {
  return text.search(HIDDEN) >= 0;
}

// The executed SQL (card.sql) is never touched; only its display and exports are.
export function visibleControls(sql: string): string {
  return sql.replace(
    HIDDEN,
    (ch) => `[U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

// A JSON text that parses back to the exact SQL, yet shows a reader of the file no hidden
// character: each is written as its \u escape. Only JSON strings can hold one.
export function escapeHiddenJson(json: string): string {
  return json.replace(HIDDEN, jsonEscape);
}

export function jsonEscape(ch: string) {
  return ch
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
}

// Display only: two or more blank lines in a row become one marked line, so padding cannot push
// what runs out of the visible box. A single blank line and a final line break stay as written,
// and every line keeps its own break: CRLF, LF, or a lone CR, which sqlBody shows as a break.
export function markBlankRuns(text: string): string {
  // Lines at even indexes, each followed by its break.
  const parts = text.split(/(\r\n?|\n)/);
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  let out = "";
  let blank: string[] = [];
  const flush = () => {
    const end = blank[blank.length - 1]?.replace(/^[^\r\n]*/, "");
    out += blank.length > 1 ? `[${blank.length} blank lines]${end}` : blank.join("");
    blank = [];
  };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] + (parts[i + 1] ?? "");
    if (parts[i].trim()) {
      flush();
      out += line;
    } else {
      blank.push(line);
    }
  }
  flush();
  return out;
}
