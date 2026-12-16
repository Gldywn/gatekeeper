SELECT pg_catalog.json_build_object(
  'name', q.name, 'schema', q.schema,
  'rows', CASE WHEN c.relkind='r' AND c.reltuples>=0 AND NOT c.relhassubclass THEN c.reltuples::bigint END,
  'rls', c.relrowsecurity,
  'kind', CASE c.relkind WHEN 'v' THEN 'view' WHEN 'f' THEN 'foreign' END,
  'columns', (
    SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  ),
  'indexes', (
    SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
      'unique', i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL,
      'columns', (
        SELECT pg_catalog.json_agg(a.attname ORDER BY key.pos)
        FROM pg_catalog.unnest(i.indkey) WITH ORDINALITY AS key(num,pos)
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=key.num
        WHERE key.pos<=i.indnkeyatts
      )
    ))
    FROM pg_catalog.pg_index i WHERE i.indrelid=c.oid AND i.indisvalid
  )
)
FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS q(schema text,name text)
JOIN pg_catalog.pg_class c ON c.relname=q.name
JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
WHERE ((q.schema IS NULL AND pg_catalog.pg_table_is_visible(c.oid)) OR n.nspname=q.schema)
  AND pg_catalog.has_schema_privilege(n.oid,'USAGE') AND pg_catalog.has_table_privilege(c.oid,'SELECT')
