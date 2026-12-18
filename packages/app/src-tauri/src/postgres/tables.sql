SELECT json_build_object('schema',n.nspname,'table',c.relname,'columns',coalesce((
  SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a
  WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    AND has_column_privilege(c.oid,a.attnum,'SELECT')
),'[]'::json))
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','v','m','p','f')
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  AND has_schema_privilege(n.oid,'USAGE') AND has_any_column_privilege(c.oid,'SELECT')
ORDER BY n.nspname,c.relname LIMIT 5001
