import { expect, it } from "vitest";
import { dbCylinderIcon } from "../../plugin/src/icons";
import postgresql from "./assets/postgresql.svg";
import sqlite from "./assets/sqlite.svg";
import { connection } from "./connection";
import { identity } from "./rail";

it("keeps database logos in the picker and uses a neutral icon for MySQL", () => {
  expect(connection).toContain(`<img alt="" src="${postgresql}"><b>PostgreSQL</b>`);
  expect(connection).toContain(`${dbCylinderIcon}<b>MySQL</b>`);
  expect(connection).toContain(`<img alt="" src="${sqlite}"><b>SQLite</b>`);
  expect(identity({ name: "Store", database: "inventory" })).toContain(dbCylinderIcon);
});

it("offers Continue for PostgreSQL and keeps unavailable engines out of the keyboard path", () => {
  expect(connection.match(/Coming soon/g)).toHaveLength(2);
  expect(connection.match(/<button[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Close"'),
    expect.stringContaining("approve"),
  ]);
  expect(connection).not.toContain("disabled");
});
