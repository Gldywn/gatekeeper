WITH targets AS (
  SELECT * FROM jsonb_to_recordset(nullif($1::jsonb->'targets','null')) t(schema text, "table" text, "column" text)
)
SELECT CASE WHEN $1::jsonb->>'count'='true' THEN to_json(count(*) OVER ())
ELSE json_build_object('schema',n.nspname,'table',c.relname,'columns',coalesce((
  SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a
  WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    AND has_column_privilege(c.oid,a.attnum,'SELECT')
    AND (NOT EXISTS (SELECT FROM targets) OR EXISTS (SELECT FROM targets t
      WHERE t.schema=n.nspname::text AND t."table"=c.relname::text AND t."column"=a.attname::text))
),'[]'::json)) END
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','v','m','p','f')
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  AND has_schema_privilege(n.oid,'USAGE') AND has_any_column_privilege(c.oid,'SELECT')
  AND (NOT EXISTS (SELECT FROM targets) OR EXISTS (SELECT FROM targets t
    WHERE t.schema=n.nspname::text AND t."table"=c.relname::text))
  AND ($1::jsonb->'after'->>0 IS NULL OR (n.nspname,c.relname) >
    (($1::jsonb->'after'->>0)::name,($1::jsonb->'after'->>1)::name))
ORDER BY n.nspname,c.relname
LIMIT CASE WHEN $1::jsonb->>'count'='true' THEN 1 ELSE 1001 END
