-- Only catalog identities cross a hidden endpoint. The adapter resolves each
-- key against this snapshot's readable columns before returning it to the window.
, fields AS (
  SELECT a.attrelid, json_agg(json_build_array(a.attnum, a.attname,
    CASE WHEN has_schema_privilege(t.typnamespace, 'USAGE') AND has_type_privilege(t.oid, 'USAGE')
      AND has_schema_privilege(declared.typnamespace, 'USAGE')
      AND has_type_privilege(declared.oid, 'USAGE')
      AND (t.typrelid=0 OR owner.oid IS NOT NULL OR t.typtype='c' AND c.relkind='c')
      -- No type modifier output function supplied by a user type.
      THEN CASE WHEN n.nspname='pg_catalog' THEN format_type(t.oid,NULL)
        ELSE quote_ident(n.nspname)||'.'||quote_ident(t.typname) END
        || CASE WHEN element.oid IS NOT NULL THEN '[]' ELSE '' END
    END) ORDER BY a.attnum) AS columns
  FROM readable_columns a JOIN readable r ON r.oid=a.attrelid
  JOIN pg_attribute attr ON (attr.attrelid,attr.attnum)=(a.attrelid,a.attnum)
  JOIN pg_type declared ON declared.oid=attr.atttypid
  -- An array's own typrelid is zero even when its element names a hidden table.
  LEFT JOIN pg_type element ON element.oid=declared.typelem AND element.typarray=declared.oid
  JOIN pg_type t ON t.oid=coalesce(element.oid,declared.oid)
  JOIN pg_namespace n ON n.oid=t.typnamespace
  LEFT JOIN readable owner ON owner.oid=t.typrelid
  LEFT JOIN pg_class c ON c.oid=t.typrelid
  GROUP BY a.attrelid
), keys AS (
  SELECT k.conrelid, json_agg(json_build_array(k.conkey,k.confrelid::bigint,k.confkey)
    ORDER BY k.oid) AS items
  FROM pg_constraint k
  WHERE k.contype='p' OR (k.contype='f' AND k.conparentid=0)
  GROUP BY k.conrelid
), hidden_sources AS (
  SELECT DISTINCT k.confrelid FROM pg_constraint k
  LEFT JOIN readable r ON r.oid=k.conrelid
  WHERE k.contype='f' AND k.conparentid=0 AND r.oid IS NULL
)
SELECT json_build_object('id',r.oid::bigint,'schema',r.nspname,'table',r.relname,
  'columns',coalesce(f.columns,'[]'::json),'keys',coalesce(k.items,'[]'::json),
  'partial',h.confrelid IS NOT NULL OR EXISTS (
    SELECT FROM pg_attribute a WHERE a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped
      AND NOT has_column_privilege(r.oid,a.attnum,'SELECT')))
FROM readable r LEFT JOIN fields f ON f.attrelid=r.oid
LEFT JOIN keys k ON k.conrelid=r.oid LEFT JOIN hidden_sources h ON h.confrelid=r.oid
WHERE $1::jsonb->>'schema'='true'
ORDER BY r.nspname,r.relname LIMIT 64001
