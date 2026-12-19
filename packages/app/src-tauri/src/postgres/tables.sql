, targets AS (
  SELECT * FROM jsonb_to_recordset(nullif($1::jsonb->'targets','null')) t(schema text, "table" text, "column" text)
)
SELECT CASE WHEN $1::jsonb->>'count'='true' THEN to_json(count(*) OVER ())
ELSE json_build_object('schema',c.nspname,'table',c.relname,'columns',coalesce((
  SELECT json_agg(a.attname ORDER BY a.attnum) FROM readable_columns a
  WHERE a.attrelid=c.oid
    AND (NOT EXISTS (SELECT FROM targets) OR EXISTS (SELECT FROM targets t
      WHERE t.schema=c.nspname::text AND t."table"=c.relname::text AND t."column"=a.attname::text))
),'[]'::json)) END
FROM readable c
WHERE (NOT EXISTS (SELECT FROM targets) OR EXISTS (SELECT FROM targets t
    WHERE t.schema=c.nspname::text AND t."table"=c.relname::text))
ORDER BY c.nspname,c.relname
LIMIT CASE WHEN $1::jsonb->>'count'='true' THEN 1 ELSE 64001 END
