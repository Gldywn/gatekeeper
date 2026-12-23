import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

test("mixes colors in a space every engine reads the same way", () => {
  // Beside a near gray, oklch keeps or drops the hue depending on the engine.
  const packages = resolve(import.meta.dirname, "../..");
  const files = globSync(["shared/*.css", "ui/src/*.css", "app/src/*.css"], { cwd: packages });
  expect(files.length).toBeGreaterThan(10);
  for (const file of files)
    expect(readFileSync(resolve(packages, file), "utf8"), file).not.toMatch(/in\s+oklch/);
});
