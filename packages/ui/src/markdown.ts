// Agent or database text after fixed text on a line, or in a table cell: escaped only where CommonMark
// or GFM give a character a meaning, it cannot end the line or open markup. GFM bare-URL links keep escapes.
export function mdText(text: string): string {
  return (
    text
      // Every Unicode mandatory break: CommonMark ends a line at CR or LF, some editors at the rest.
      .replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ")
      .replace(/[\\`*~[|]/g, "\\$&")
      // An underscore between two letters or digits can neither open nor close emphasis.
      .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
      // A trailing run of # would close an ATX heading and vanish from it. One match per run keeps
      // a long run that is not trailing linear.
      .replace(/(?<!#)#+(?=\s*$)/g, (run) => run.replace(/#/g, "\\#"))
      // Entities, not backslashes: original Markdown passes \< through and reads raw HTML after it.
      // \w as Markdown.pl reads a reference, so &not_x; cannot decode there either.
      .replace(/&(?=#|\w+;)/g, "&amp;")
      .replace(/</g, "&lt;")
  );
}
