// Marks from the icon set the app draws agents with (@thesvg/icons, MIT).
import { svg as beekeeper } from "@thesvg/icons/beekeeper-studio";
import { svg as claude } from "@thesvg/icons/claude-code";
import { svg as codex } from "@thesvg/icons/codex";
import { svg as cursor } from "@thesvg/icons/cursor";
import { svg as gemini } from "@thesvg/icons/gemini";
import { svg as github } from "@thesvg/icons/github";
import { svg as kimi } from "@thesvg/icons/kimi";
import { svg as opencode } from "@thesvg/icons/opencode";

// Strip the brand files' embedded styles so each section can color its own marks.
const mark = (svg: string) =>
  svg.replace(
    /<\?xml[^>]*>|<!--[\s\S]*?-->|<defs>[\s\S]*?<\/defs>|<style>[\s\S]*?<\/style>|<title>[\s\S]*?<\/title>/g,
    "",
  );

export const agents: [name: string, svg: string][] = [
  ["Claude Code", mark(claude)],
  ["Codex", mark(codex)],
  ["OpenCode", mark(opencode)],
  ["Gemini", mark(gemini)],
  ["Kimi", mark(kimi)],
  ["Cursor", mark(cursor)],
];

export const githubMark = mark(github);
export const beekeeperMark = mark(beekeeper);
