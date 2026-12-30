import { expect, it } from "vitest";
import { dbCylinderIcon } from "../../ui/src/icons";
import mysql from "./assets/mysql.svg";
import postgresql from "./assets/postgresql.svg";
import sqlite from "./assets/sqlite.svg";
import { connection } from "./connection";
import { connectionContext, identity, labeled } from "./rail";

it("shows each logo in the picker and keeps the database icon for saved connections", () => {
  expect(connection).toContain(`<img alt="" src="${postgresql}"><b>PostgreSQL</b>`);
  expect(connection).toContain(`<img alt="" src="${mysql}"><b>MySQL</b><span>Coming soon</span>`);
  expect(connection).toContain(`<img alt="" src="${sqlite}"><b>SQLite</b>`);
  expect(identity({ name: "Store", database: "inventory" })).toContain(dbCylinderIcon);
});

it("keeps the rail letters and full accessible names in compact contexts", () => {
  const profiles = labeled(
    ["Billing", "Books"].map((name) => ({
      name,
      profileId: name,
      database: "store",
    })),
  );
  expect(profiles[0].label).not.toBe(profiles[1].label);
  for (const profile of profiles) {
    const html = connectionContext(profile);
    expect(html).toContain(`aria-label="${profile.name}, store"`);
    expect(html).not.toContain(`title="${profile.name}"`);
    expect(html).toContain('title="store"');
    expect(html).toContain(`data-label="${profile.label}"`);
    expect(html).toContain('tabindex="0"');
  }
});

it("offers Continue for PostgreSQL and keeps unavailable engines out of the keyboard path", () => {
  expect(connection.match(/Coming soon/g)).toHaveLength(2);
  expect(connection.match(/<button[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Close"'),
    expect.stringContaining('aria-haspopup="dialog"'),
    expect.stringContaining("approve"),
  ]);
  expect(connection).not.toContain("disabled");
});
