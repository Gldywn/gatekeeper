SELECT pg_catalog.json_build_object(
  'name', q.name, 'schema', q.schema,
  'rows', CASE WHEN c.relkind='r' AND c.reltuples>=0 AND NOT c.relhassubclass THEN c.reltuples::bigint END,
  'rls', c.relrowsecurity,
  'plain', c.relkind='r' AND NOT c.relhassubclass AND NOT c.relrowsecurity
    AND NOT c.relhasrules AND c.relpersistence='p' AND $1::jsonb->'path'->>0='pg_catalog'
    AND NOT EXISTS (
      SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
      WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        AND (t.typnamespace<>'pg_catalog'::pg_catalog.regnamespace OR t.typtype<>'b')
    ),
  'kind', CASE c.relkind WHEN 'v' THEN 'view' WHEN 'f' THEN 'foreign' END,
  'columns', (
    SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  ),
  'indexes', (
    SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
      'unique', i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL,
      -- An integer literal can select a different equality operator from
      -- the one that enforces uniqueness. Require an exact built-in match.
      'integerLookup', i.indnkeyatts=1 AND EXISTS (
        SELECT FROM pg_catalog.pg_attribute k
        JOIN pg_catalog.pg_opclass oc ON oc.oid=i.indclass[0]
        JOIN pg_catalog.pg_amop search ON search.amopfamily=oc.opcfamily
        JOIN pg_catalog.pg_operator op ON op.oid=search.amopopr
        WHERE k.attrelid=c.oid AND k.attnum=i.indkey[0] AND k.attcollation=i.indcollation[0]
          AND oc.opcdefault AND oc.opcnamespace='pg_catalog'::pg_catalog.regnamespace
          AND search.amoppurpose='s' AND op.oprnamespace='pg_catalog'::pg_catalog.regnamespace
          AND op.oprname='=' AND op.oprleft=k.atttypid
          AND op.oprright=pg_catalog.pg_typeof(1)::pg_catalog.oid
      ),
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
FROM pg_catalog.jsonb_to_recordset($1::jsonb->'relations') AS q(schema text,name text)
CROSS JOIN LATERAL (
  SELECT r.* FROM pg_catalog.pg_class r
  JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
  LEFT JOIN pg_catalog.jsonb_array_elements_text($1::jsonb->'path')
    WITH ORDINALITY AS path(name,pos) ON path.name=n.nspname
  WHERE r.relname=q.name AND (n.nspname=q.schema OR (q.schema IS NULL AND path.pos IS NOT NULL))
  ORDER BY path.pos LIMIT 1
) c
WHERE pg_catalog.has_schema_privilege(c.relnamespace,'USAGE') AND pg_catalog.has_table_privilege(c.oid,'SELECT')
