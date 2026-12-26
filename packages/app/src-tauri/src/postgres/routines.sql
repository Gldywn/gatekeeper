-- No argument evaluation or type-based overload choice. Every candidate in
-- scope that accepts the call's argument count must pass the catalog checks,
-- except one that takes an added type no value in the read can have.
WITH RECURSIVE refs AS (
  SELECT q.kind, q.name, q.schema, q.args, q.typed, q.hidden
  FROM jsonb_to_recordset($1::jsonb->'refs')
    q(kind text, name text, schema text, args int, typed int[], hidden boolean)
), scope AS (
  SELECT q.kind, q.name, q.args, q.typed, q.hidden, n.oid AS ns
  FROM refs q JOIN pg_namespace n ON
    n.nspname = q.schema OR (q.schema IS NULL AND ($1::jsonb->'path') ? n.nspname::text)
), used AS (
  -- The columns the read uses, where every name in it could be bound.
  SELECT q.* FROM jsonb_to_recordset(nullif($1::jsonb->'used','null'))
    q(schema text, name text, columns text[])
), types(oid, relation, whole) AS (
  -- Added types a value in the read can have: the row type of a relation, the columns it uses
  -- and a type it names, then their elements, arrays, domain bases and fields. The fields of a
  -- relation's row type are its columns. Reading a partitioned table compares the keys of its
  -- partitions, so all its columns count.
  SELECT r.reltype, r.oid, false
  FROM scope s JOIN pg_class r ON r.relnamespace=s.ns AND r.relname=s.name
  WHERE s.kind='relation' AND r.reltype>=16384
  UNION
  SELECT a.atttypid, r.oid, true
  FROM scope s JOIN pg_class r ON r.relnamespace=s.ns AND r.relname=s.name
  JOIN pg_namespace n ON n.oid=s.ns JOIN pg_attribute a ON a.attrelid=r.oid
  WHERE s.kind='relation' AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid>=16384
    AND (r.relkind='p' OR NOT EXISTS (
        SELECT FROM used u WHERE (u.schema,u.name)=(n.nspname,r.relname))
      OR EXISTS (SELECT FROM used u WHERE (u.schema,u.name)=(n.nspname,r.relname)
        AND a.attname=ANY(u.columns)))
  UNION
  SELECT t.oid, NULL, true FROM scope s JOIN pg_type t ON t.typnamespace=s.ns AND t.typname=s.name
  WHERE s.kind='type' AND t.oid>=16384
  UNION
  SELECT l.oid, t.relation, t.whole FROM types t JOIN pg_type y ON y.oid=t.oid CROSS JOIN LATERAL (
    SELECT unnest(ARRAY[y.typelem,y.typarray,y.typbasetype])
    UNION ALL
    SELECT a.atttypid FROM pg_attribute a
    WHERE t.whole AND a.attrelid=y.typrelid AND a.attnum>0 AND NOT a.attisdropped
  ) l(oid) WHERE l.oid>=16384
), unsafe AS (
  -- What an added type can run is its own output function (every base type brings one), the
  -- functions of a range, an operator class, a cast or a domain check. A value can meet each
  -- without the read naming it. A check can hide a call in SQL text, so any check waits.
  SELECT t.* FROM types t JOIN pg_type y ON y.oid=t.oid
  WHERE y.typoutput::oid>=16384 OR y.typtype NOT IN ('b','c','d','e')
    OR EXISTS (SELECT FROM pg_opclass o WHERE o.opcintype=t.oid)
    OR EXISTS (SELECT FROM pg_cast c WHERE t.oid IN (c.castsource,c.casttarget)
      AND (c.castfunc<>0 OR c.castsource>=16384 AND c.casttarget>=16384))
    OR EXISTS (SELECT FROM pg_constraint k WHERE k.contypid=t.oid AND k.contype='c')
), absent AS (
  -- An added base type in the read is unsafe already. Without one, only a bare literal or an
  -- implicit cast from a built-in type can give a value of that type.
  SELECT t.oid FROM pg_type t WHERE t.oid>=16384 AND t.typtype='b' AND t.typelem=0
    AND NOT EXISTS (SELECT FROM pg_cast c
      WHERE c.casttarget=t.oid AND c.castcontext='i' AND c.castsource<16384)
), named AS (
  -- Defaults can fill trailing arguments and a variadic parameter takes one or more.
  SELECT s.*,p.oid AS id,p.oid AS implementation,true AS is_proc,p.proargtypes::oid[] AS inputs
  FROM scope s JOIN pg_proc p ON p.pronamespace=s.ns AND p.proname=s.name
  WHERE s.kind IN ('call','field') AND (s.args IS NULL OR p.pronargs=s.args
    OR s.args<p.pronargs AND s.args+p.pronargdefaults>=p.pronargs
    OR p.provariadic<>0 AND s.args>=p.pronargs)
  UNION ALL
  SELECT s.*,o.oid,o.oprcode::oid,false,ARRAY[o.oprleft,o.oprright]
  FROM scope s JOIN pg_operator o ON o.oprnamespace=s.ns AND o.oprname=s.name
  WHERE s.kind='operator'
  UNION ALL
  -- A type name in function or field notation can coerce to that type. A pseudo-type leaves a
  -- literal bare, whatever typed says, so it gets no implementation and the read waits.
  SELECT s.*,t.oid,CASE WHEN t.typtype<>'p' THEN t.typinput::oid END,false,NULL
  FROM scope s JOIN pg_type t ON t.typnamespace=s.ns AND t.typname=s.name
  WHERE s.kind IN ('type','call') OR s.kind='field' AND s.args IS NOT NULL
), candidates AS (
  SELECT c.* FROM named c WHERE NOT EXISTS (
    SELECT FROM unnest(c.inputs) WITH ORDINALITY i(type,pos) JOIN absent a ON a.oid=i.type
    WHERE i.pos=ANY(c.typed))
), judged AS (
  -- An added type the read names is judged above, with everything it leads to.
  SELECT c.*, (c.kind<>'type' OR c.id<16384) AND (
     c.ns <> 'pg_catalog'::regnamespace OR c.id >= 16384
     OR p.oid IS NULL OR p.pronamespace <> 'pg_catalog'::regnamespace OR p.oid >= 16384
     OR EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass
                AND d.objid=p.oid AND d.deptype='e')) AS added,
    -- A field without an argument count has a row as its base. A function that returns unknown
    -- keeps a literal bare.
    (c.kind<>'field' OR c.args IS NOT NULL) AND
      (p.proparallel IS DISTINCT FROM 's' OR p.provolatile='v' OR p.proretset
       OR p.prorettype='unknown'::regtype
       -- A stable function can look up server data by a name hidden from the model.
       OR c.hidden AND c.is_proc AND p.prokind='f' AND p.provolatile='s') AS opaque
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
) AND NOT EXISTS (SELECT FROM rejected) AND NOT EXISTS (SELECT FROM unsafe) AND NOT EXISTS (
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
), 'relation', (
  SELECT format('%I.%I', n.nspname, r.relname)
  FROM unsafe u JOIN pg_class r ON r.oid=u.relation JOIN pg_namespace n ON n.oid=r.relnamespace
  ORDER BY r.oid LIMIT 1
))
