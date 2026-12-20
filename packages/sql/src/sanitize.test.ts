import { describe, expect, it } from "vitest";
import { hasHidden, visibleControls } from "./sanitize";

const marker = (cp: number) => `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);

// Every space separator but U+0020 (Unicode's Zs), written out so the test does not restate the rule.
const SPACES = [0x00a0, 0x1680, ...range(0x2000, 0x200a), 0x202f, 0x205f, 0x3000];

it("detects hidden characters independently on every call", () => {
  expect(hasHidden("text\u200b")).toBe(true);
  expect(hasHidden("\u200b")).toBe(true);
  expect(hasHidden("plain text\n\t")).toBe(false);
});

describe("visibleControls", () => {
  it("surfaces a bidi override that would reorder the reviewer's view", () => {
    const rlo = String.fromCodePoint(0x202e);
    const out = visibleControls(`SELECT 1 -- ${rlo}evil`);
    expect(out).not.toContain(rlo);
    expect(out).toContain("[U+202E]");
  });

  it("surfaces zero-width, isolate, and BOM characters", () => {
    for (const cp of [0x200b, 0x200f, 0x061c, 0x2066, 0x2069, 0x2060, 0xfeff]) {
      expect(visibleControls(`a${String.fromCodePoint(cp)}b`)).toBe(`a${marker(cp)}b`);
    }
  });

  // SECURITY: PostgreSQL takes these into an unquoted name, so a space the human reads can be
  // part of an alias that swallows the WHERE after it.
  it("surfaces every space but U+0020", () => {
    const nbsp = "\u00a0";
    expect(visibleControls(`DELETE FROM t x${nbsp}WHERE${nbsp}false`)).toBe(
      "DELETE FROM t x[U+00A0]WHERE[U+00A0]false",
    );
    for (const cp of SPACES) {
      const ch = String.fromCodePoint(cp);
      const m = marker(cp);
      // Inside a name, between tokens, inside a value.
      expect(visibleControls(`SELECT a${ch}b FROM t`), m).toBe(`SELECT a${m}b FROM t`);
      expect(visibleControls(`SELECT a${ch}FROM t`), m).toBe(`SELECT a${m}FROM t`);
      expect(visibleControls(`SELECT 'a${ch}b'`), m).toBe(`SELECT 'a${m}b'`);
    }
  });

  it("surfaces tag characters, five hex digits and all", () => {
    for (const cp of range(0xe0000, 0xe007f)) {
      const ch = String.fromCodePoint(cp);
      expect(visibleControls(`SELECT 'a${ch}b'`)).toBe(
        `SELECT 'a[U+${cp.toString(16).toUpperCase()}]b'`,
      );
    }
    // A run of them spells hidden ASCII; each one shows.
    const hidden = [..."DROP"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    expect(visibleControls(`SELECT 1${hidden}`)).toBe(
      "SELECT 1[U+E0044][U+E0052][U+E004F][U+E0050]",
    );
  });

  it("surfaces the other characters that draw nothing", () => {
    for (const cp of [
      0x00ad, // soft hyphen
      0x034f, // combining grapheme joiner
      0x115f,
      0x1160,
      0x3164,
      0xffa0, // Hangul fillers
      0x17b4,
      0x17b5,
      0x180b,
      0x180e, // Mongolian vowel separator
      0x2065, // reserved between the invisible operators and the isolates
      0xfe00,
      0xfe0f, // variation selectors
      0xfff0, // reserved
      0x1bca0,
      0x1d173,
      0xe0100, // variation selector supplement
      0xe0fff, // last reserved default-ignorable
    ]) {
      const ch = String.fromCodePoint(cp);
      const m = marker(cp);
      expect(visibleControls(`SELECT a${ch}b FROM t`), m).toBe(`SELECT a${m}b FROM t`);
      expect(visibleControls(`SELECT a${ch} FROM t`), m).toBe(`SELECT a${m} FROM t`);
      expect(visibleControls(`SELECT 'a${ch}b'`), m).toBe(`SELECT 'a${m}b'`);
    }
  });

  // Unicode keeps these out of the default-ignorable set, yet each draws nothing or a blank, and
  // PostgreSQL takes each into a name. The list holds only what the properties miss.
  it("surfaces the characters that look blank but have neither property", () => {
    const blanks = [
      0x2800, // braille pattern blank
      ...range(0xfff9, 0xfffb), // interlinear annotation controls
      0xfffc, // object replacement character, a blank one space wide in Chromium's monospace
      ...range(0x13430, 0x13440), // Egyptian hieroglyph format controls
      0x13441,
      0x13442, // Egyptian hieroglyph full and half blank
      0x16fe4, // Khitan small script filler
      0x1d159, // musical symbol null notehead
    ];
    for (const cp of blanks) {
      const ch = String.fromCodePoint(cp);
      expect(/[\p{Cc}\p{Z}\p{Default_Ignorable_Code_Point}]/u.test(ch), marker(cp)).toBe(false);
      expect(visibleControls(`SELECT a${ch}b FROM t`), marker(cp)).toBe(
        `SELECT a${marker(cp)}b FROM t`,
      );
    }
    // Their neighbours draw a glyph and stay as written.
    for (const cp of [0x2801, 0xfffd, 0x1342f, 0x13443, 0x16fe3, 0x1d158, 0x1d15a]) {
      expect(visibleControls(String.fromCodePoint(cp)), marker(cp)).toBe(String.fromCodePoint(cp));
    }
  });

  it("leaves ordinary SQL with tabs and newlines untouched", () => {
    const sql = "SELECT *\n\tFROM users\r\nWHERE id = 1";
    expect(visibleControls(sql)).toBe(sql);
    // Visible non-ASCII stays as written.
    const text = "SELECT 'café', 'Straße', '東京', '😀' FROM t";
    expect(visibleControls(text)).toBe(text);
  });
});
