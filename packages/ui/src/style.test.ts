import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const packages = resolve(import.meta.dirname, "../..");
const files = globSync(["shared/*.css", "ui/src/**/*.css", "app/src/**/*.css"], { cwd: packages });

test("mixes colors in a space every engine reads the same way", () => {
  // Beside a near gray, oklch keeps or drops the hue depending on the engine.
  expect(files.length).toBeGreaterThan(10);
  for (const file of files)
    expect(readFileSync(resolve(packages, file), "utf8"), file).not.toMatch(/in\s+oklch/);
});

test("keeps all keyframes opt-in and loops only progress and the setup invitation", () => {
  const loops = new Set(["trace-shield", "invitation-wave", "spin", "gather", "meet", "wait-dot"]);
  for (const file of files) {
    const css = readFileSync(resolve(packages, file), "utf8");
    const scopes: string[] = [];
    for (const [, rule, separator] of css
      .replaceAll(/\/\*.*?\*\//gs, "")
      .matchAll(/([^;{}]*)([;{}])/g)) {
      const text = rule.trim();
      if (
        text !== "animation: none" &&
        (text.startsWith("@keyframes") || /^animation(?:-name|-iteration-count)?\s*:/.test(text))
      ) {
        expect(scopes, `${file} ${text}`).toContain(
          "@media (prefers-reduced-motion: no-preference)",
        );
        for (const value of text.slice(text.indexOf(":") + 1).split(",")) {
          if (/\binfinite\b/.test(value))
            expect(loops, `${file} ${value}`).toContain(value.trim().split(/\s/)[0]);
        }
      }
      if (separator === "{") scopes.push(text);
      if (separator === "}") scopes.pop();
    }
  }
});
