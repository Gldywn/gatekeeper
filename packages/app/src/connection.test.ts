import { expect, it } from "vitest";
import { dbCylinderIcon } from "../../plugin/src/icons";
import postgresql from "./assets/postgresql.svg";
import sqlite from "./assets/sqlite.svg";
import { connection } from "./connection";
import { identity } from "./rail";

it("labels engines once and keeps MySQL neutral", () => {
  const elephant = `<img alt="" src="${postgresql}">`;
  expect(connection).toContain(`${elephant}<b>PostgreSQL</b>`);
  expect(connection).toContain(`${dbCylinderIcon}<b>MySQL</b>`);
  expect(connection).toContain(`<img alt="" src="${sqlite}"><b>SQLite</b>`);
  expect(identity({ name: "Store", database: "inventory" })).toContain(elephant);
});

it("offers Continue for PostgreSQL and keeps unavailable engines out of the keyboard path", () => {
  expect(connection.match(/Coming soon/g)).toHaveLength(2);
  expect(connection.match(/<button[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Close"'),
    expect.stringContaining("approve"),
  ]);
  expect(connection).not.toContain("disabled");
});
