// Ordinary reads that cover the forms of a SELECT, over the tables of test-db. The unit tests put
// them through the model input and the plan, the conformance suite through the native driver.
export const passes = [
  // Each kind of operator expression the parser declares. A test checks that none is missing.
  "SELECT id FROM orders WHERE total BETWEEN 10 AND 50",
  "SELECT id FROM orders WHERE total NOT BETWEEN 10 AND 50",
  "SELECT id FROM orders WHERE total BETWEEN SYMMETRIC 50 AND 10",
  "SELECT id FROM orders WHERE total NOT BETWEEN SYMMETRIC 50 AND 10",
  "SELECT -total, total * 2, status || 'x', id OPERATOR(pg_catalog.+) 1 FROM orders",
  "SELECT id FROM orders WHERE id = ANY (ARRAY[1, 2]) AND id <> ALL (ARRAY[3])",
  "SELECT id FROM orders WHERE id IS DISTINCT FROM 1 AND status IS NOT DISTINCT FROM 'paid'",
  "SELECT nullif(status, 'paid') FROM orders WHERE id IN (1, 2) AND id NOT IN (3)",
  "SELECT id FROM products WHERE sku LIKE 'SKU%' OR sku NOT LIKE 'a!%' ESCAPE '!' OR sku ILIKE 's%'",
  "SELECT id FROM products WHERE sku SIMILAR TO 'SKU%' AND sku ~ '^S'",
  // Constants that the grammar adds itself, or makes from a keyword.
  "SELECT id FROM orders WHERE created_at > now() - interval '1' day",
  "SELECT interval '1:30' hour to minute, (created_at - created_at)::interval day FROM orders",
  "SELECT status::char, 5::bit, substring(status FOR 2) FROM orders",
  "SELECT normalize(status, NFC), status IS NFC NORMALIZED FROM orders",
  "SELECT id FROM orders ORDER BY id FETCH FIRST ROW ONLY",
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) CYCLE i SET seen USING path SELECT i FROM n",
  // Constants, casts and collations.
  "SELECT 1, 1.5, -2, 0x1F, E'a', $$a$$, B'101', true, false, null, date '2025-01-01', timestamptz '2025-01-01', interval '7 days'",
  "SELECT id::text, CAST(id AS bigint), total::numeric(10, 2), '{1}'::int[], created_at::date, status COLLATE \"C\" FROM orders",
  // Functions with a syntax of their own.
  "SELECT extract(year FROM created_at), created_at AT TIME ZONE 'UTC', date_trunc('day', created_at) FROM orders",
  "SELECT position('a' IN status), substring(status FROM 1 FOR 2), trim(BOTH 'x' FROM status), overlay(status PLACING 'x' FROM 1) FROM orders",
  "SELECT current_date, current_timestamp, localtime, current_user, (created_at, created_at) OVERLAPS (created_at, created_at) FROM orders",
  // Conditions, arrays and rows.
  "SELECT CASE WHEN total > 10 THEN 'a' END, CASE status WHEN 'paid' THEN 1 ELSE 0 END, coalesce(status, ''), greatest(id, 2), least(id, 2) FROM orders",
  "SELECT id FROM orders WHERE NOT (total IS NULL OR status IS NOT NULL) AND (id = 1) IS NOT TRUE",
  "SELECT ARRAY[id, 1], (ARRAY[id])[1], (ARRAY[id])[1:2], ARRAY(SELECT id FROM products), ROW(id, status), (id, status) = (1, 'a'), o FROM orders o",
  "SELECT '{\"a\":1}'::jsonb -> 'a', '{\"a\":1}'::jsonb @> '{}', ('{\"a\":1}'::jsonb)['a']",
  // Calls, aggregates and windows.
  "SELECT round(total, 1), make_interval(days => 1), concat(VARIADIC ARRAY[status, 'b']) FROM orders",
  "SELECT count(*), count(DISTINCT status), string_agg(status, ',' ORDER BY id), sum(total) FILTER (WHERE id > 1) FROM orders",
  "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY id), mode() WITHIN GROUP (ORDER BY status) FROM orders",
  "SELECT row_number() OVER (), sum(total) OVER w, avg(total) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM orders WINDOW w AS (PARTITION BY status ORDER BY id)",
  // Subqueries, FROM and joins.
  "SELECT id FROM orders o WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id) AND user_id IN (SELECT id FROM users) AND id > ALL (SELECT 0)",
  "SELECT (SELECT max(id) FROM users), q.n FROM orders o, LATERAL (SELECT count(*) AS n FROM order_items i WHERE i.order_id = o.id) q",
  "SELECT sku FROM users JOIN orders USING (id) NATURAL JOIN products LEFT JOIN order_items i ON i.product_id = products.id CROSS JOIN (VALUES (1)) v(x)",
  "SELECT x.a, l FROM ONLY products AS x(a), lower('A') l",
  // Clauses.
  "SELECT DISTINCT ON (status) status, id FROM orders ORDER BY status DESC NULLS LAST, id USING > LIMIT 5 OFFSET 1",
  "SELECT status, count(*), grouping(status) FROM orders GROUP BY GROUPING SETS ((status), ()), ROLLUP (status), CUBE (status) HAVING count(*) > 1",
  "SELECT id FROM orders ORDER BY id FETCH FIRST 5 ROWS WITH TIES",
  "SELECT id FROM orders UNION SELECT id FROM users INTERSECT ALL SELECT id FROM products EXCEPT SELECT 1",
  "WITH a AS MATERIALIZED (SELECT id FROM orders), b AS NOT MATERIALIZED (SELECT id FROM a) SELECT id FROM b",
  "VALUES (1, 'a'), (2, 'b')",
  "TABLE products",
];

// Reads that wait on purpose, with the check that holds them. "input" never reaches a model, and
// the native driver does not see it.
export const waits: [sql: string, check: "input" | "permissions" | "routines"][] = [
  // The person wrote a literal where the grammar takes no parameter. It must not leave the app.
  ["SELECT status::varchar(10) FROM orders", "input"],
  ["SELECT created_at::timestamp(0) FROM orders", "input"],
  ["SELECT current_timestamp(0)", "input"],
  ["SELECT '{1}'::int[3]", "input"],
  // Volatile, or builds rows.
  ["SELECT random()", "routines"],
  ["SELECT n FROM generate_series(1, 3) n", "routines"],
  // Nodes without a dependency rule.
  ["SELECT id FROM orders TABLESAMPLE system (10)", "permissions"],
  ["SELECT JSON_OBJECT('a': id) FROM orders", "permissions"],
  ["SELECT status IS JSON FROM orders", "permissions"],
  ["SELECT xmlforest(id) FROM orders", "permissions"],
  // Only the server knows whether this names the current database.
  ["SELECT id FROM gatekeeper_test.public.orders", "permissions"],
];
