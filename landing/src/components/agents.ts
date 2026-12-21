// Marks from the icon set the app draws agents with (@thesvg/icons, MIT).
import { svg as claude } from "@thesvg/icons/claude-code";
import { svg as codex } from "@thesvg/icons/codex";
import { svg as cursor } from "@thesvg/icons/cursor";
import { svg as gemini } from "@thesvg/icons/gemini-google";
import { svg as kimi } from "@thesvg/icons/kimi";
import { svg as opencode } from "@thesvg/icons/opencode";

// Each section colors its own marks. The same SVG root can appear more than once.
const mark = (svg: string) =>
  svg
    .replace(/<\?xml[^>]*>|<!--[\s\S]*?-->|<style>[\s\S]*?<\/style>|<title>[\s\S]*?<\/title>/g, "")
    .replace(/(<svg\b[^>]*?)\s+id="[^"]+"/, "$1");

export const agents: [name: string, svg: string][] = [
  ["Claude Code", mark(claude)],
  ["Codex", mark(codex)],
  ["OpenCode", mark(opencode)],
  ["Gemini", mark(gemini)],
  ["Kimi", mark(kimi)],
  ["Cursor", mark(cursor)],
];
