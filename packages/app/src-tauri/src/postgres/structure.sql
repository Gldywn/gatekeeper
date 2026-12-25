-- Never send default expressions. A partial column grant
-- must not reveal other columns through a foreign key or an index.
WITH visible AS MATERIALIZED (
  SELECT c.oid, n.nspname, c.relname
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
    AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND has_schema_privilege(n.oid, 'USAGE') AND has_any_column_privilege(c.oid, 'SELECT')
  ORDER BY n.nspname, c.relname LIMIT 5001
)
SELECT json_build_object(
  'name', t.relname, 'schema', t.nspname,
  'incomplete', NOT has_table_privilege(t.oid,'SELECT'),
  'columns', (
    SELECT json_agg(json_strip_nulls(json_build_object(
      'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
      -- One past the service cap so a partial list is never presented as complete.
      'enum', CASE WHEN e.oid IS NOT NULL THEN json_build_object('values', ARRAY(
        SELECT enumlabel FROM pg_enum WHERE enumtypid=e.oid ORDER BY enumsortorder LIMIT 101
      )) END,
      -- Only CHECKs about this column alone, or its domain. The service keeps the values they
      -- list and drops their text. A CHECK an inheriting table does not share with its parent
      -- says which rows that partition holds, which can name a customer.
      'checks', (
        SELECT json_agg(pg_get_constraintdef(k.oid)) FROM pg_constraint k
        -- Both index columns on each side, or the planner can scan all constraints per column.
        WHERE (k.conrelid,k.contypid) IN ((t.oid,0),(0,a.atttypid))
          AND k.contype='c' AND k.convalidated
          AND (k.conrelid=0 OR k.conkey=ARRAY[a.attnum]
            AND (k.coninhcount>0 OR NOT EXISTS (SELECT FROM pg_inherits WHERE inhrelid=t.oid)))
      ),
      'required', NULLIF((a.attnotnull OR ty.typnotnull) AND NOT flags.automatic, false),
      'automatic', NULLIF(flags.automatic, false),
      'primaryKey', EXISTS (SELECT FROM pg_index i WHERE i.indrelid=t.oid AND i.indisprimary
                            AND a.attnum=ANY((i.indkey::smallint[])[0:i.indnkeyatts-1]))
    )) ORDER BY a.attnum)
    FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid
    LEFT JOIN pg_type e ON e.typtype='e'
      AND e.oid=coalesce(nullif(ty.typbasetype,0),nullif(ty.typelem,0),ty.oid)
    CROSS JOIN LATERAL (
      SELECT a.atthasdef OR a.attidentity<>''
        OR ty.typdefault IS NOT NULL AS automatic
    ) flags
    WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege(t.oid,a.attnum,'SELECT')
  ),
  'foreignKeys', (
    SELECT json_agg(keys) FROM (
      SELECT a.attname AS "column", r.relname AS "refTable", b.attname AS "refColumn"
      FROM pg_constraint k JOIN visible r ON r.oid=k.confrelid
      CROSS JOIN LATERAL unnest(k.conkey,k.confkey) AS pair(src,dst)
      JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=pair.src
      JOIN pg_attribute b ON b.attrelid=k.confrelid AND b.attnum=pair.dst
      WHERE k.conrelid=t.oid AND k.contype='f'
        AND has_column_privilege(t.oid,a.attnum,'SELECT')
        AND has_column_privilege(r.oid,b.attnum,'SELECT')
      LIMIT 1001
    ) keys
  )
)
FROM visible t ORDER BY t.nspname,t.relname
