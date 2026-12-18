-- No argument evaluation or overload guessing. Every candidate in scope
-- must be from the initial catalog, even if a different one looks likelier.
WITH refs AS (
  SELECT q.kind, q.name, q.schema
  FROM jsonb_to_recordset($1::jsonb->'refs') q(kind text, name text, schema text)
), scope AS (
  SELECT q.kind, q.name, n.oid AS ns
  FROM refs q JOIN pg_namespace n ON
    n.nspname = q.schema OR (q.schema IS NULL AND ($1::jsonb->'path') ? n.nspname::text)
), candidates AS (
  -- A type name in function notation can invoke its input routine.
  SELECT s.kind,s.name,s.ns,p.oid AS id,p.oid AS implementation,true AS is_proc
  FROM scope s JOIN pg_proc p ON p.pronamespace=s.ns AND p.proname=s.name
  WHERE s.kind IN ('call','field')
  UNION ALL
  SELECT s.kind,s.name,s.ns,o.oid,o.oprcode::oid,false
  FROM scope s JOIN pg_operator o ON o.oprnamespace=s.ns AND o.oprname=s.name
  WHERE s.kind='operator'
  UNION ALL
  SELECT s.kind,s.name,s.ns,t.oid,t.typinput::oid,false
  FROM scope s JOIN pg_type t ON t.typnamespace=s.ns AND t.typname=s.name
  WHERE s.kind IN ('type','call')
), rejected AS (
  SELECT c.* FROM candidates c LEFT JOIN pg_proc p ON p.oid=c.implementation
  WHERE c.ns <> 'pg_catalog'::regnamespace OR c.id >= 16384
     OR p.oid IS NULL OR p.pronamespace <> 'pg_catalog'::regnamespace OR p.oid >= 16384
     OR EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass
                AND d.objid=p.oid AND d.deptype='e')
)
SELECT json_build_object('safe', NOT EXISTS (
  SELECT FROM refs q WHERE q.kind NOT IN ('field','relation') AND NOT EXISTS (
    SELECT FROM candidates c JOIN pg_namespace n ON n.oid=c.ns
    WHERE c.kind=q.kind AND c.name=q.name AND (q.schema IS NULL OR n.nspname=q.schema)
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
  WHERE c.kind='call' AND c.is_proc
  ORDER BY c.id LIMIT 1
))
