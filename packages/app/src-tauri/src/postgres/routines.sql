-- No argument evaluation or type-based overload choice. Every candidate in
-- scope that accepts the call's argument count must be a parallel-safe built-in.
WITH refs AS (
  SELECT q.kind, q.name, q.schema, q.args
  FROM jsonb_to_recordset($1::jsonb->'refs') q(kind text, name text, schema text, args int)
), scope AS (
  SELECT q.kind, q.name, q.args, n.oid AS ns
  FROM refs q JOIN pg_namespace n ON
    n.nspname = q.schema OR (q.schema IS NULL AND ($1::jsonb->'path') ? n.nspname::text)
), candidates AS (
  -- Defaults can fill trailing arguments and a variadic parameter takes one or more.
  SELECT s.kind,s.name,s.args,s.ns,p.oid AS id,p.oid AS implementation,true AS is_proc
  FROM scope s JOIN pg_proc p ON p.pronamespace=s.ns AND p.proname=s.name
  WHERE s.kind IN ('call','field') AND (s.args IS NULL OR p.pronargs=s.args
    OR s.args<p.pronargs AND s.args+p.pronargdefaults>=p.pronargs
    OR p.provariadic<>0 AND s.args>=p.pronargs)
  UNION ALL
  SELECT s.kind,s.name,s.args,s.ns,o.oid,o.oprcode::oid,false
  FROM scope s JOIN pg_operator o ON o.oprnamespace=s.ns AND o.oprname=s.name
  WHERE s.kind='operator'
  UNION ALL
  -- A type name in function or field notation can coerce to that type.
  SELECT s.kind,s.name,s.args,s.ns,t.oid,t.typinput::oid,false
  FROM scope s JOIN pg_type t ON t.typnamespace=s.ns AND t.typname=s.name
  WHERE s.kind IN ('type','call') OR s.kind='field' AND s.args IS NOT NULL
), judged AS (
  SELECT c.*, c.ns <> 'pg_catalog'::regnamespace OR c.id >= 16384
     OR p.oid IS NULL OR p.pronamespace <> 'pg_catalog'::regnamespace OR p.oid >= 16384
     OR EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass
                AND d.objid=p.oid AND d.deptype='e') AS added,
    -- Built-ins that run SQL text or open a named relation are not parallel safe. None takes
    -- a row (field ref without a count); a field naming no column fails the permission plan.
    (c.kind<>'field' OR c.args IS NOT NULL) AND p.proparallel IS DISTINCT FROM 's' AS opaque
  FROM candidates c LEFT JOIN pg_proc p ON p.oid=c.implementation
), rejected AS (
  SELECT * FROM judged WHERE added OR opaque
)
SELECT json_build_object('safe', NOT EXISTS (
  SELECT FROM refs q WHERE q.kind NOT IN ('field','relation') AND NOT EXISTS (
    SELECT FROM candidates c JOIN pg_namespace n ON n.oid=c.ns
    WHERE c.kind=q.kind AND c.name=q.name AND c.args IS NOT DISTINCT FROM q.args
      AND (q.schema IS NULL OR n.nspname=q.schema)
  )
) AND NOT EXISTS (SELECT FROM rejected) AND NOT EXISTS (
  -- Even SELECT * invokes output routines. Include casts from table fields,
  -- including domains and arrays whose elements may use custom I/O.
  SELECT FROM scope s JOIN pg_class r ON r.relnamespace=s.ns AND r.relname=s.name
  JOIN pg_attribute a ON a.attrelid=r.oid
  WHERE s.kind='relation' AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid>=16384
) AND NOT EXISTS (
  -- A post-initdb cast can change conversion between two built-in types.
  SELECT FROM pg_cast WHERE castsource<16384 AND casttarget<16384
    AND (oid>=16384 OR castfunc::oid>=16384)
), 'routine', (
  SELECT format('%I.%I', n.nspname, c.name)
  FROM rejected c JOIN pg_namespace n ON n.oid=c.ns
  WHERE c.kind IN ('call','field') AND c.is_proc AND c.added
  ORDER BY c.id LIMIT 1
), 'builtin', (
  SELECT c.name FROM rejected c
  WHERE c.kind IN ('call','field') AND c.is_proc AND NOT c.added
  ORDER BY c.id LIMIT 1
))
