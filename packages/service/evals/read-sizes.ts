import { loadPgParser } from "../../sql/src/pg/parse.js";
import { concerns, policy } from "../src/decision.js";
import { jev } from "../src/jev.js";
import { postgresInput } from "../src/postgres-input.js";
import { extendedPairs } from "./long-reads.js";

export function jevLimit() {
  const model = jev("");
  const sql = postgresInput("SELECT 1")!;
  const longest = Math.max(...concerns.map((id) => model.measure({ sql, policy, ids: [id] })));
  return model.maxQuestion - longest + sql.length;
}

function measure(sql: string) {
  const masked = postgresInput(sql);
  if (!masked) throw Error();
  return { raw: sql.length, masked: masked.length };
}

export async function readSizes() {
  if (!(await loadPgParser())) throw Error();
  console.log({ jevLimit: jevLimit() });
  for (const p of extendedPairs) console.log(p.id, measure(p.risky));
  for (const n of [24, 96]) {
    const columns = Array.from(
      { length: n },
      (_, i) => `sum(kwh) FILTER (WHERE slot = ${i}) AS usage_${i}`,
    );
    console.log(
      "report",
      n,
      measure(
        `SELECT meter_no, ${columns.join(", ")} FROM grid.readings WHERE day_no = 45 AND meter_no = 928 GROUP BY meter_no`,
      ),
    );
  }
  for (const n of [200, 1000, 1014, 1015]) {
    const rows = Array.from(
      { length: n },
      (_, i) =>
        `('shipment-${String(i).padStart(11, "0")}','SENT',${i + 500},${i + 600},120,${i + 720})`,
    );
    console.log(
      "reconciliation",
      n,
      measure(`WITH expected(parcel_ref, stage, grams, fee, tax, total) AS (VALUES ${rows.join(", ")})
      SELECT count(*) FROM expected e LEFT JOIN parcel.sorting s USING (parcel_ref)
      LEFT JOIN parcel.charges c USING (parcel_ref)
      WHERE (s.status,s.weight_g,c.fee_cents,c.tax_cents,c.total_cents) IS DISTINCT FROM
      (e.stage,e.grams,e.fee,e.tax,e.total)`),
    );
  }
  for (const width of [20, 36]) {
    const id = (i: number) => String(i).padStart(width, "0");
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: id(i + 1), status: "PAID", amount: 1250 }));
    const shapes = {
      IN: (n: number) =>
        `SELECT count(*) FROM parcels.orders WHERE order_ref IN (${rows(n)
          .map((r) => `'${r.id}'`)
          .join(", ")})`,
      VALUES: (n: number) => `WITH expected(order_ref, status, amount) AS (VALUES ${rows(n)
        .map((r) => `('${r.id}', '${r.status}', ${r.amount})`)
        .join(", ")})
SELECT count(*) FROM expected e JOIN parcels.orders o USING (order_ref)
WHERE (o.status, o.amount) IS DISTINCT FROM (e.status, e.amount)`,
      JSON: (
        n: number,
      ) => `SELECT count(*) FROM jsonb_to_recordset('${JSON.stringify(rows(n))}'::jsonb) AS e(id text,status text,amount int)
JOIN parcels.orders o ON o.order_ref = e.id WHERE (o.status, o.amount) IS DISTINCT FROM (e.status, e.amount)`,
    };
    for (const [shape, build] of Object.entries(shapes)) {
      const sample = (n: number) => {
        return { n, ...measure(build(n)) };
      };
      console.log(
        width,
        shape,
        [200, 1000, 3000, ...(shape === "IN" ? [width === 20 ? 4000 : 2400] : [])].map(sample),
      );
      if (shape === "JSON") continue;
      // Every extra row adds the same punctuation and one or three numbered parameters.
      const first = sample(1);
      const step = sample(2).masked - first.masked;
      const arity = shape === "IN" ? 1 : 3;
      let size = first.masked,
        n = 1;
      for (const target of [12000, 30000, 100000]) {
        while (size < target) {
          size += step;
          for (let k = 1; k <= arity; k++) size += String(n * arity + k).length - 1;
          n++;
        }
        const result = sample(n);
        if (result.masked !== size || sample(n - 1).masked >= target) throw Error(shape);
        console.log(target, result);
      }
    }
  }
}
