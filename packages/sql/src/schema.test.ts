import { describe, expect, it } from "vitest";
import { analyzeTableOps, statementReceipt } from "./inspect";
import { tablesPg } from "./pg/inspect";
import {
  classifyColumn,
  clientColumns,
  looksLikeClientData,
  looksLikePii,
  piiColumns,
} from "./schema";

describe("analyzeTableOps", () => {
  const pg = "postgresql";

  it("returns no write targets for a plain read", () => {
    expect(analyzeTableOps("SELECT * FROM audit.users", pg)).toEqual({
      writes: [],
      reads: ["audit.users"],
      writeOp: null,
    });
  });

  it("splits an INSERT ... SELECT into its write target and read source", () => {
    expect(analyzeTableOps("INSERT INTO audit SELECT * FROM users", pg)).toEqual({
      writes: ["audit"],
      reads: ["users"],
      writeOp: "insert",
    });
  });

  it("reports a delete/update target as a write, and names the operation", () => {
    expect(analyzeTableOps("DELETE FROM users WHERE id = 1", pg)).toEqual({
      writes: ["users"],
      reads: [],
      writeOp: "delete",
    });
    expect(analyzeTableOps("UPDATE users SET name = 'x' WHERE id = 1", pg)).toEqual({
      writes: ["users"],
      reads: [],
      writeOp: "update",
    });
  });

  it("names the target of a SELECT ... INTO, which the table list never carries", () => {
    expect(analyzeTableOps("SELECT * INTO staging_copy FROM crm.people", pg)).toEqual({
      writes: ["staging_copy"],
      reads: ["crm.people"],
      writeOp: "create",
    });
  });

  it("names the SELECT ... INTO target when the read comes from a CTE, which is no table", () => {
    expect(
      analyzeTableOps(
        "WITH recent AS (SELECT * FROM crm.people) SELECT * INTO staging_copy FROM recent",
        pg,
      ),
    ).toEqual({
      writes: ["staging_copy"],
      reads: ["crm.people"],
      writeOp: "create",
    });
  });

  it("names a SELECT ... INTO target carried by a later UNION branch", () => {
    expect(
      analyzeTableOps(
        "SELECT id FROM crm.people UNION SELECT id INTO staging_copy FROM billing.firms",
        pg,
      ),
    ).toEqual({
      writes: ["staging_copy"],
      reads: ["crm.people", "billing.firms"],
      writeOp: "create",
    });
  });

  it("reads a quoted SELECT ... INTO target as a table, not as a file path", () => {
    expect(analyzeTableOps('SELECT * INTO "Staging Copy" FROM crm.people', pg)).toEqual({
      writes: ["Staging Copy"],
      reads: ["crm.people"],
      writeOp: "create",
    });
  });

  it("names the view a CREATE VIEW defines, qualified when the SQL qualifies it", () => {
    expect(analyzeTableOps("CREATE VIEW people_v AS SELECT * FROM crm.people", pg)).toEqual({
      writes: ["people_v"],
      reads: ["crm.people"],
      writeOp: "create",
    });
    expect(
      analyzeTableOps("CREATE OR REPLACE VIEW billing.people_v AS SELECT * FROM crm.people", pg),
    ).toEqual({
      writes: ["billing.people_v"],
      reads: ["crm.people"],
      writeOp: "create",
    });
  });

  it("still reports a CREATE TABLE ... AS SELECT target exactly once", () => {
    expect(analyzeTableOps("CREATE TABLE staging_copy AS SELECT * FROM crm.people", pg)).toEqual({
      writes: ["staging_copy"],
      reads: ["crm.people"],
      writeOp: "create",
    });
  });

  it("returns null when the statement will not parse", () => {
    expect(analyzeTableOps("VACUUM", pg)).toBeNull();
  });
});

describe("looksLikePii", () => {
  it("flags person, contact, and secret columns regardless of separators", () => {
    for (const name of [
      "email",
      "customer_email",
      "phoneNumber",
      "phone",
      "home_address",
      "billing_address",
      "postal_code",
      "ssn",
      "date_of_birth",
      "first_name",
      "lastName",
      "iban",
      "password_hash",
      "api_token",
      "salary",
    ]) {
      expect(looksLikePii(name), name).toBe(true);
    }
  });

  it("does not flag ordinary columns", () => {
    for (const name of [
      "id",
      "user_id",
      "created_at",
      "amount",
      "status",
      "table_name",
      "product_name",
      "username",
    ]) {
      expect(looksLikePii(name), name).toBe(false);
    }
  });

  it("never flags identifier columns even when the name embeds a PII word", () => {
    for (const name of [
      "billingAddressId",
      "shippingAddressId",
      "address_id",
      "ADDRESS_ID",
      "order_id",
    ]) {
      expect(looksLikePii(name), name).toBe(false);
    }
  });
});

// A broad set of column names covering the personal and secret data a schema
// tends to hold: every one must be caught, and the id and generic columns around
// them must not be. Extend both lists as needed.
describe("looksLikePii across a broad column set", () => {
  it("catches the sensitive columns", () => {
    for (const name of [
      "IBAN",
      "BIC",
      "bankAccountIBAN",
      "bankAccountBIC",
      "bankAccountAddress",
      "bankAccountOwnerName",
      "ownerName",
      "cardNumber",
      "email",
      "contactEmail",
      "senderEmail",
      "targetEmail",
      "replyToEmail",
      "phone",
      "firstName",
      "lastName",
      "birthDate",
      "birthdate",
      "nationality",
      "address1",
      "address2",
      "formattedAddress",
      "zip",
      "password",
      "secret",
      "clientSecret",
      "token",
      "apiKey",
      "pin",
    ]) {
      expect(looksLikePii(name), name).toBe(true);
    }
  });

  it("leaves ids and generic columns alone", () => {
    for (const name of [
      "id",
      "userId",
      "companyId",
      "billingAddressId",
      "shippingAddressId",
      "addressId",
      "bankAccountId",
      "externalUserId",
      "cardId",
      "amount",
      "status",
      "title",
      "description",
      "slug",
      "quantity",
      "createdAt",
      "updatedAt",
      "hostname",
      "ip",
      "ipAddress",
      "ip_address",
      "ipv4",
      "client_ip",
    ]) {
      expect(looksLikePii(name), name).toBe(false);
    }
  });
});

describe("tablesPg", () => {
  it.each([
    ["a plain read", "SELECT id, email FROM users", [{ schema: null, name: "users" }]],
    ["a schema qualifier", "SELECT * FROM audit.users", [{ schema: "audit", name: "users" }]],
    [
      "a join",
      "SELECT u.email FROM users u JOIN orders o ON o.user_id = u.id",
      [
        { schema: null, name: "users" },
        { schema: null, name: "orders" },
      ],
    ],
    [
      "neither a CTE nor a relation it creates",
      "WITH x AS (SELECT id FROM crm.people) SELECT id INTO copy FROM x",
      [{ schema: "crm", name: "people" }],
    ],
    [
      "a real table whose name a CTE in a subquery reuses",
      "SELECT * FROM real_table WHERE EXISTS (WITH real_table AS (SELECT 1) SELECT 1 FROM real_table)",
      [{ schema: null, name: "real_table" }],
    ],
    [
      "what a CTE reads",
      "WITH pay AS (SELECT id FROM po.attempt) SELECT e.id FROM po.event e JOIN pay ON pay.id = e.id",
      [
        { schema: "po", name: "attempt" },
        { schema: "po", name: "event" },
      ],
    ],
    [
      "a table named like a CTE that comes later",
      "WITH a AS (SELECT * FROM b), b AS (SELECT 1 AS x) SELECT * FROM a",
      [{ schema: null, name: "b" }],
    ],
    [
      "no CTE under RECURSIVE, whatever the order",
      "WITH RECURSIVE a AS (SELECT * FROM b), b AS (SELECT 1 AS x) SELECT * FROM a",
      [],
    ],
  ])("lists %s", (_, sql, tables) => {
    expect(tablesPg(sql)).toEqual(tables);
  });

  it("returns null when the statement cannot be parsed", () => {
    expect(tablesPg("this is not a query at all !@#")).toBeNull();
  });
});

// Which returned names count as which category; tracing what is returned is analyzeOutput's.
describe("piiColumns", () => {
  it("keeps the names that read as personal, once each", () => {
    expect(piiColumns(["id", "email", "contact_email", "email"])).toEqual([
      "email",
      "contact_email",
    ]);
  });

  it("returns nothing when no name looks sensitive", () => {
    expect(piiColumns(["id", "status", "amount"])).toEqual([]);
  });
});

describe("looksLikeClientData", () => {
  it("flags a client company's identity and commercial terms", () => {
    for (const name of [
      "company",
      "company_name",
      "companyName",
      "organization",
      "organisation_name",
      "raison_sociale",
      "employer",
      "client_name",
      "customerName",
      "account_name",
      "headcount",
      "contract_value",
      "contractAmount",
      "siren",
      "siret",
      "vat",
      "tva",
      "rcs",
      "mrr",
      "arr",
    ]) {
      expect(looksLikeClientData(name), name).toBe(true);
    }
  });

  it("does not flag ids, generic columns, or short-token substrings", () => {
    for (const name of [
      "company_id",
      "companyId",
      "account_id",
      "id",
      "status",
      "amount",
      "price",
      "created_at",
      "private", // must not match the exact token "vat"
      "array", // must not match the exact token "arr"
      "category",
    ]) {
      expect(looksLikeClientData(name), name).toBe(false);
    }
  });
});

describe("classifyColumn", () => {
  it("labels personal data, company data, or neither, with personal data winning a tie", () => {
    expect(classifyColumn("email")).toBe("pii");
    expect(classifyColumn("company_name")).toBe("client");
    expect(classifyColumn("company_email")).toBe("pii");
    expect(classifyColumn("company_id")).toBeNull();
    expect(classifyColumn("status")).toBeNull();
    expect(classifyColumn("ip")).toBeNull();
  });
});

describe("clientColumns", () => {
  it("keeps the names that read as company data", () => {
    expect(clientColumns(["id", "siren", "company", "status"])).toEqual(["siren", "company"]);
  });

  it("is disjoint from piiColumns: a personal column never counts as company data", () => {
    expect(piiColumns(["email", "company"])).toEqual(["email"]);
    expect(clientColumns(["email", "company"])).toEqual(["company"]);
  });
});

describe("PostgreSQL's own parse tree", () => {
  const pg = "postgresql";

  it("names the targets of MERGE, TRUNCATE and DROP, and keeps several targets generic", () => {
    expect(
      analyzeTableOps("MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE", pg),
    ).toEqual({
      writes: ["t"],
      reads: ["s"],
      writeOp: "merge",
    });
    expect(analyzeTableOps("TRUNCATE a.t1, t2", pg)).toEqual({
      writes: ["a.t1", "t2"],
      reads: [],
      writeOp: "truncate",
    });
    expect(analyzeTableOps("DROP TABLE a.t1, t2", pg)?.writes).toEqual(["a.t1", "t2"]);
    expect(statementReceipt("DROP TABLE a.t1, t2", pg)).toBeNull();
    expect(statementReceipt("TRUNCATE a.t1, t2", pg)).toBeNull();
  });

  it("lists no CTE among the tables a statement reads", () => {
    expect(
      analyzeTableOps(
        "WITH stuck AS (SELECT id FROM po.orders) UPDATE po.orders SET s = 1 WHERE id IN (SELECT id FROM stuck)",
        pg,
      ),
    ).toEqual({ writes: ["po.orders"], reads: ["po.orders"], writeOp: "update" });
  });

  it("names no table for a statement it does not model", () => {
    expect(analyzeTableOps("VACUUM crm.people", pg)).toBeNull();
  });
});

describe("statementReceipt", () => {
  it.each([
    [
      "SELECT id FROM invoices i JOIN customers c ON c.id = i.customer_id",
      "SELECT",
      ["invoices", "customers"],
    ],
    ["UPDATE invoices SET status = 'void' WHERE id = 1", "UPDATE", ["invoices"]],
    ["INSERT INTO contact_archive (id) SELECT id FROM customers", "INSERT", ["contact_archive"]],
    ["DELETE FROM sessions WHERE last_seen < now()", "DELETE", ["sessions"]],
    ["DROP TABLE tmp_imports", "DROP", ["tmp_imports"]],
    ["TRUNCATE sessions", "TRUNCATE", ["sessions"]],
    ["CREATE INDEX ON sessions (id)", "CREATE INDEX", []],
  ])("names %s as one operation on its tables", (sql, op, tables) => {
    expect(statementReceipt(sql, "postgresql")).toEqual({ op, tables });
  });

  it.each([
    "WITH recent AS (SELECT id FROM invoices) UPDATE invoices SET status = 'x' WHERE id IN (SELECT id FROM recent)",
    "SELECT * INTO staging_copy FROM crm.people",
    "SELECT 1; SELECT 2",
    "SELECT 1",
    "not sql at all",
  ])("stays generic for %s", (sql) => {
    expect(statementReceipt(sql, "postgresql")).toBeNull();
  });
});
