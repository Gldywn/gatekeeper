import { expect, it } from "vitest";
import { dbCylinderIcon } from "../../plugin/src/icons";
import mysql from "./assets/mysql.svg";
import postgresql from "./assets/postgresql.svg";
import sqlite from "./assets/sqlite.svg";
import { connection } from "./connection";
import { identity } from "./rail";

it("shows each logo in the picker and keeps the database icon for saved connections", () => {
  expect(connection).toContain(`<img alt="" src="${postgresql}"><b>PostgreSQL</b>`);
  expect(connection).toContain(`<img alt="" src="${mysql}"><b>MySQL</b><span>Coming soon</span>`);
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
