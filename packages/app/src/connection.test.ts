import { expect, it } from "vitest";
import { connection } from "./connection";

it("keeps unavailable engines and Continue out of the keyboard path", () => {
  expect(connection.match(/Coming soon/g)).toHaveLength(2);
  expect(connection.match(/<button[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Close"'),
    expect.stringContaining("disabled"),
  ]);
});
