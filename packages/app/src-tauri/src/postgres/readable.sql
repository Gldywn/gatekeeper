-- Only offer changes to objects available in Permissions. Enforcement must
-- still cover every dependency, including inaccessible base tables of views.
WITH RECURSIVE readable AS (
  SELECT c.oid, n.nspname, c.relname
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE c.relkind IN ('r','v','m','p','f')
    AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND has_schema_privilege(n.oid,'USAGE') AND has_any_column_privilege(c.oid,'SELECT')
), readable_columns AS (
  SELECT a.attrelid, a.attnum, a.attname FROM pg_attribute a
  WHERE a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(a.attrelid,a.attnum,'SELECT')
)
