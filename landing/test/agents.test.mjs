import assert from "node:assert/strict";
import test from "node:test";
import { agents } from "../src/components/agents.ts";

test("repeated agent marks need no document IDs or external SVG definitions", () => {
  for (const [name, svg] of agents) {
    assert.doesNotMatch(svg, /\sid=|url\(#|href="#/, name);
  }
});
