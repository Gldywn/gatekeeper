-- Resolve the original search path without planning the proposed statement.
, sources AS (
  SELECT row_number() OVER () AS source_id, q.*, r.oid, r.nspname, coalesce(q.alias,q.name) AS label
  FROM jsonb_to_recordset($1::jsonb->'sources') q(name text, schema text, alias text, joins integer[])
  LEFT JOIN LATERAL (
    SELECT c.oid, n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN jsonb_array_elements_text($1::jsonb->'path') WITH ORDINALITY p(name,pos)
      ON p.name=n.nspname::text
    WHERE c.relname::text=q.name AND (q.schema=n.nspname::text OR q.schema IS NULL AND p.pos IS NOT NULL)
    ORDER BY p.pos LIMIT 1
  ) r ON true
), fields AS (
  SELECT f.*, row_number() OVER () AS id
  FROM jsonb_to_recordset($1::jsonb->'fields') f(name text, qualifier text, schema text,
    "using" integer, lhs integer, rhs integer, output boolean)
), matches AS (
  SELECT f.id,s.source_id,a.attname::text AS col, f.output, f."using",
    f."using"=ANY(s.joins) AS lhs, -f."using"=ANY(s.joins) AS rhs
  FROM fields f JOIN sources s ON (f.qualifier IS NULL OR f.qualifier=s.label)
    AND (f.schema IS NULL OR (s.alias IS NULL AND f.schema=s.nspname::text))
  JOIN pg_attribute a ON a.attrelid=s.oid AND a.attnum>0 AND NOT a.attisdropped
    AND (f.name IS NULL OR f.name=a.attname::text)
), direct AS (
  -- Keep an unqualified table target for each occurrence that supplies only rows.
  -- Keep the conservative matches on join keys and aliases for enforcement only.
  SELECT s.oid, m.col, bool_or(NOT coalesce(m.output,false) AND
    (m."using" IS NULL OR coalesce(m.lhs OR m.rhs,false))) AS referenced
  FROM sources s LEFT JOIN matches m USING(source_id) GROUP BY s.oid,m.col
), touched(oid,col,direction,referenced) AS (
  SELECT oid,col,0,coalesce(referenced,true) FROM direct
  UNION
  -- Inheritance preserves column identity. View dependencies come from
  -- the whole definition and can hold a read even for a row-only source.
  SELECT link.oid, link.col, link.direction, link.direction=0 OR t.referenced FROM touched t
  CROSS JOIN LATERAL (
    -- Follow inheritance in either direction without walking into siblings.
    SELECT i.inhrelid AS oid, t.col, 1 AS direction FROM pg_inherits i
      WHERE i.inhparent=t.oid AND t.direction>=0
    UNION ALL
    SELECT i.inhparent,t.col,-1 FROM pg_inherits i WHERE i.inhrelid=t.oid AND t.direction<=0
    UNION ALL
    -- PostgreSQL records view dependencies for the whole definition. Include
    -- its predicates even when only one output column was requested.
    SELECT d.refobjid,a.attname::text,0 FROM pg_rewrite w
    JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid
      AND d.refclassid='pg_class'::regclass AND d.refobjid<>w.ev_class
    -- Dependency zero can mean a composite row. Any column may be read.
    LEFT JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum>0 AND NOT a.attisdropped
      AND (d.refobjsubid=0 OR a.attnum=d.refobjsubid)
    WHERE w.ev_class=t.oid AND w.ev_type='1'
  ) link
), resolved AS (
  SELECT oid,col,bool_or(referenced) AS referenced FROM touched GROUP BY oid,col
), targets AS (
  SELECT n.nspname AS schema,c.relname AS "table",t.col AS "column",
    a.attnum IS NOT NULL AND t.referenced AS editable, coalesce(d.referenced,false) AS direct
  FROM resolved t JOIN pg_class c ON c.oid=t.oid JOIN pg_namespace n ON n.oid=c.relnamespace
  LEFT JOIN direct d ON d.oid=t.oid AND d.col=t.col
  LEFT JOIN readable r ON r.oid=c.oid
  LEFT JOIN readable_columns a ON a.attrelid=r.oid AND a.attname::text=t.col
  LIMIT 32769
), viewed AS (
  SELECT d.refobjid AS oid FROM touched t JOIN pg_rewrite w ON w.ev_class=t.oid AND w.ev_type='1'
  JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid
    AND d.refclassid='pg_class'::regclass
), code AS (
  -- A read runs code it never names: view rules, row security policies, and
  -- index and constraint expressions that planning can evaluate.
  SELECT d.refclassid, d.refobjid FROM (SELECT DISTINCT oid FROM touched) t
  JOIN pg_class c ON c.oid=t.oid
  CROSS JOIN LATERAL (
    SELECT 'pg_rewrite'::regclass, w.oid FROM pg_rewrite w WHERE w.ev_class=c.oid AND w.ev_type='1'
    UNION ALL
    -- Through a view, policies apply to the view owner rather than the login.
    SELECT 'pg_policy'::regclass, p.oid FROM pg_policy p WHERE p.polrelid=c.oid
      AND c.relrowsecurity AND (row_security_active(c.oid) OR c.oid IN (SELECT oid FROM viewed))
    UNION ALL
    SELECT 'pg_class'::regclass, i.indexrelid FROM pg_index i WHERE i.indrelid=c.oid
    UNION ALL
    SELECT 'pg_constraint'::regclass, k.oid FROM pg_constraint k WHERE k.conrelid=c.oid
  ) o(classid, objid)
  JOIN pg_depend d ON d.classid=o.classid AND d.objid=o.objid
), unchecked AS (
  -- PostgreSQL records no dependency on pinned built-ins, so these are all added
  -- routines and operators, whose code no check can vouch for.
  SELECT p.oid, format('%I.%I', n.nspname, p.proname) AS qualified
  FROM code d LEFT JOIN pg_operator o ON d.refclassid='pg_operator'::regclass AND o.oid=d.refobjid
  JOIN pg_proc p ON p.oid=CASE WHEN d.refclassid='pg_proc'::regclass THEN d.refobjid
    ELSE o.oprcode::oid END
  JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE p.oid>=16384 OR p.pronamespace<>'pg_catalog'::regnamespace OR EXISTS (
    SELECT FROM pg_depend e WHERE e.classid='pg_proc'::regclass AND e.objid=p.oid AND e.deptype='e')
  UNION ALL
  SELECT o.oid, NULL FROM code d JOIN pg_operator o
    ON d.refclassid='pg_operator'::regclass AND o.oid=d.refobjid
  WHERE o.oid>=16384 OR o.oprnamespace<>'pg_catalog'::regnamespace
)
SELECT json_build_object(
  'code', coalesce((SELECT json_build_object('routine', (SELECT qualified FROM unchecked
      WHERE qualified IS NOT NULL ORDER BY oid LIMIT 1))
    WHERE EXISTS (SELECT FROM unchecked)), 'false'::json),
  'unresolved', EXISTS (SELECT FROM sources WHERE oid IS NULL)
    -- Some system views have no recorded dependencies on pinned objects.
    OR EXISTS (SELECT FROM touched t JOIN pg_class c ON c.oid=t.oid WHERE c.relkind='v'
      AND NOT EXISTS (SELECT FROM pg_rewrite w JOIN pg_depend d ON d.objid=w.oid
        AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
        WHERE w.ev_class=c.oid AND w.ev_type='1' AND d.refobjid<>c.oid))
    OR EXISTS (SELECT FROM fields f LEFT JOIN matches m ON f.id=m.id
      GROUP BY f.id,f.name,f."using",f.lhs,f.rhs HAVING count(m.source_id)=0 OR
      (f.name IS NOT NULL AND f."using" IS NULL AND count(m.source_id)<>1) OR
      (f."using" IS NOT NULL AND (count(*) FILTER (WHERE m.lhs)<>coalesce(f.lhs,1)
        OR count(*) FILTER (WHERE m.rhs)<>coalesce(f.rhs,1)))),
  'targets',coalesce((SELECT json_agg(t) FROM targets t),'[]'::json)
)
