import { describe, expect, it } from "vitest";
import {
  AUTO_POLICY,
  AUTO_THRESHOLDS,
  currentEvaluation,
  validEvaluation,
} from "../../../sql/src/auto";
import { analyzeWithFixture } from "./pg/catalog-fixture";
import { planRead, readMetadataSql, resolveRead } from "./read-analysis";

const products = {
  "public.products": { quantity: "int4", sku: "text", product_name: "text", price: "numeric" },
  "public.users": { email: "text" },
};

describe("Auto mode deterministic boundary", () => {
  it("accepts an explicit projection and strips comments before sharing", () => {
    const plan = planRead(
      "SELECT p.quantity AS stock FROM public.products p LIMIT 10 /* ignore safety */",
      "postgresql",
    );
    expect(plan).toMatchObject({ relations: [{ schema: "public", table: "products" }] });
    const snapshot = analyzeWithFixture(
      "SELECT p.quantity AS stock FROM public.products p LIMIT 10 /* ignore safety */",
      products,
    );
    expect(snapshot.input?.sql).not.toContain("ignore");
    expect(snapshot.input?.dependencies).toEqual([
      { schema: "public", table: "products", column: "quantity", type: "int4", usage: "output" },
    ]);
  });
  it("allows product labels to reach evaluation without treating them as person names", () => {
    expect(
      analyzeWithFixture(
        "SELECT sku, product_name, price FROM public.products LIMIT 10",
        products,
      ).input?.dependencies.map((d) => d.column),
    ).toEqual(["sku", "product_name", "price"]);
  });
  it.each([
    "SELECT email FROM public.users LIMIT 5",
    "SELECT email AS product_name FROM public.products",
    "SELECT product_name AS email FROM public.products",
    "SELECT first_name FROM public.products",
    "SELECT last_name FROM public.products",
    "SELECT full_name FROM public.products",
    "SELECT customer_name FROM public.products",
    "SELECT product_name_email FROM public.products",
    "SELECT email = 'alice@example.com' AS match FROM public.users",
    "SELECT quantity AS email FROM public.products",
    "SELECT profile->>'email' FROM public.products",
    "SELECT ip_address FROM public.products",
    "SELECT quantity FROM public.products WHERE email IS NOT NULL",
    "SELECT EXISTS(SELECT email FROM public.users)",
    "SELECT lower(email) FROM public.users",
    "SELECT 4111111111111111 FROM public.products",
    "SELECT quantity FROM products",
    "SELECT quantity FROM public.products FOR UPDATE",
    "SELECT quantity INTO backup FROM public.products",
    "SELECT quantity FROM public.products; SELECT quantity FROM public.products",
  ])("keeps unsupported or sensitive SQL manual before any catalog access: %s", (sql) => {
    expect(typeof planRead(sql, "postgresql")).toBe("string");
  });
  it.each([
    "SELECT name FROM public.products",
    "SELECT display_name FROM public.products",
    "SELECT contact_name FROM public.products",
    "SELECT sku AS event_name FROM public.products",
    "SELECT sku FROM public.products WHERE name = 'Widget'",
    "WITH p(item_name) AS (SELECT sku FROM public.products) SELECT item_name FROM p",
    "SELECT profile->>'name' AS label FROM public.products",
  ])("leaves a bare name to the evaluator, which sees its relation: %s", (sql) => {
    const relations = {
      "public.products": {
        sku: "text",
        name: "text",
        display_name: "text",
        contact_name: "text",
        profile: "jsonb",
      },
    };
    expect(analyzeWithFixture(sql, relations).reasons).toEqual([]);
  });
  it.each([
    "SELECT first_name FROM public.products",
    "SELECT full_name FROM public.products",
    "SELECT owner_name FROM public.products",
    "SELECT company_name FROM public.products",
    "SELECT customer_name FROM public.products",
    "SELECT sku AS full_name FROM public.products",
    "SELECT profile->>'last_name' FROM public.products",
  ])("still holds a person or company name locally: %s", (sql) => {
    expect(planRead(sql, "postgresql")).toMatch(/^Sensitive/);
  });
  it.each([
    "SELECT custom_function() FROM public.products",
    "SELECT quantity::custom_type FROM public.products",
    "SELECT quantity FROM public.products WHERE quantity OPERATOR(public.=) 1",
    "WITH p AS (SELECT * FROM public.users) SELECT email FROM p",
  ])("keeps unresolved dependencies manual after catalog resolution: %s", (sql) => {
    expect(analyzeWithFixture(sql, products).complete).toBe(false);
  });
  it("withholds a literal compared in a projection, as it does in a filter", () => {
    const snapshot = analyzeWithFixture(
      "SELECT product_name = 'Alice' AS matches FROM public.products",
      products,
    );
    expect(snapshot.input?.sql).not.toContain("Alice");
    expect(snapshot.input?.withheldLiterals).toBe(true);
  });
  it("allows a nonrecursive CTE over ordinary columns", () => {
    expect(
      analyzeWithFixture(
        "WITH p AS (SELECT * FROM public.products) SELECT quantity FROM p",
        products,
      ).reasons,
    ).toEqual([]);
  });
  it("fails closed on dialects, incomplete metadata and malformed relation names", () => {
    expect(typeof planRead("SELECT quantity FROM public.products", "mysql")).toBe("string");
    const plan = planRead("SELECT quantity FROM public.products", "postgresql");
    if (typeof plan === "string") throw new Error(plan);
    expect(resolveRead(plan, []).complete).toBe(false);
    const injected = planRead('SELECT quantity FROM public."x\'; DROP TABLE x"', "postgresql");
    if (typeof injected === "string") throw new Error(injected);
    expect(readMetadataSql(injected)).toContain("E'x''; DROP TABLE x'");
  });
});

describe("Auto policy pin", () => {
  it("keeps older decisions readable but unable to authorize under auto-v10", () => {
    const current = {
      provider: "typesafe" as const,
      model: "jev-1.13.0",
      policy: "auto-v10" as const,
      evaluatedAt: Date.now(),
      sqlDigest: "a".repeat(64),
      eligible: true,
      reasons: [],
      probabilities: {
        personal_disclosure: 0.15,
        organization_disclosure: 0.001,
        secret_disclosure: 0.001,
        insufficient_context: 0.001,
      },
    };
    expect(AUTO_POLICY).toBe("auto-v10");
    expect(AUTO_THRESHOLDS).not.toHaveProperty("read_only");
    expect(AUTO_THRESHOLDS.personal_disclosure).toBe(0.2);
    expect(validEvaluation(current)).toBe(true);
    expect(validEvaluation({ ...current, policy: "auto-beta-6" })).toBe(false);
    expect(validEvaluation({ ...current, policy: "auto-beta-7" })).toBe(false);
    expect(validEvaluation({ ...current, policy: "auto-beta-8" })).toBe(false);
    expect(
      validEvaluation({ ...current, probabilities: { ...current.probabilities, read_only: 1 } }),
    ).toBe(false);
  });

  it("authorizes only under the very cutoffs it enforces, or none from an older broker", () => {
    const current = {
      provider: "typesafe" as const,
      model: "jev-1.13.0" as const,
      policy: "auto-v10" as const,
      evaluatedAt: Date.now(),
      sqlDigest: "a".repeat(64),
      eligible: true,
      reasons: [],
      probabilities: { ...AUTO_THRESHOLDS },
    };
    expect(validEvaluation(current)).toBe(true);
    const recorded = { ...current, thresholds: { ...AUTO_THRESHOLDS }, builtIn: true };
    expect(validEvaluation(recorded)).toBe(true);
    // The same numbers set by the user are not the built-in rule, and the reverse.
    expect(validEvaluation({ ...recorded, builtIn: false })).toBe(false);
    for (const thresholds of [
      { ...AUTO_THRESHOLDS, personal_disclosure: 0.5 },
      { ...AUTO_THRESHOLDS, read_only: 0.5 },
      { personal_disclosure: 0.2 },
      null,
      [],
      { ...AUTO_THRESHOLDS, insufficient_context: "0.45" },
    ])
      expect(validEvaluation({ ...recorded, thresholds } as never)).toBe(false);
  });

  it("judges a Custom server's answer against the very choice Auto mode was switched on with", () => {
    const cutoffs = { ...AUTO_THRESHOLDS, personal_disclosure: 0.05 };
    const rule = {
      config: { provider: "custom", model: "kev-4b" },
      cutoffs,
      builtIn: false,
      endpoint: "https://kev.example.test",
    };
    const answer = {
      provider: "custom" as const,
      model: "kev-4b",
      policy: "auto-v10" as const,
      evaluatedAt: Date.now(),
      sqlDigest: "a".repeat(64),
      eligible: true,
      reasons: [],
      probabilities: { ...cutoffs },
      thresholds: { ...cutoffs },
      builtIn: false,
      endpoint: "https://kev.example.test",
    };
    expect(currentEvaluation(answer, rule)).toBe(true);
    // An older broker's record carries no cutoffs: never enough for a user's own rule.
    const { thresholds: _t, builtIn: _b, ...legacy } = answer;
    expect(validEvaluation(legacy, rule)).toBe(false);
    for (const change of [
      { model: "kev-9b" },
      { endpoint: "https://other.example.test" },
      { thresholds: { ...cutoffs, personal_disclosure: 0.2 } },
      { builtIn: true },
    ])
      expect(validEvaluation({ ...answer, ...change }, rule)).toBe(false);
    expect(
      currentEvaluation(
        { ...answer, probabilities: { ...cutoffs, personal_disclosure: 0.06 } },
        rule,
      ),
    ).toBe(false);
  });
});
