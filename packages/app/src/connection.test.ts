import { expect, it } from "vitest";
import { connection } from "./connection";

it("offers Continue for PostgreSQL and keeps unavailable engines out of the keyboard path", () => {
  expect(connection.match(/Coming soon/g)).toHaveLength(2);
  expect(connection.match(/<button[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Close"'),
    expect.stringContaining("approve"),
  ]);
  expect(connection).not.toContain("disabled");
});
