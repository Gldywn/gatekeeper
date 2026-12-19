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
), seeds(oid, down) AS (
  -- The named relations, and their ancestors, whose code a partition read can consult.
  SELECT oid, true FROM sources WHERE oid IS NOT NULL
  UNION
  SELECT i.inhparent, false FROM seeds s JOIN pg_inherits i ON i.inhrelid=s.oid
), runs(classid, objid, relation, invoker, down) AS (
  -- Objects whose code a read can run. Below a view, policies apply to its owner, so the
  -- login's roles no longer decide which ones run.
  SELECT 'pg_class'::regclass::oid, oid, true, true, down FROM seeds
  UNION
  SELECT n.* FROM runs r CROSS JOIN LATERAL (
    -- A relation reads its partitions or children. A view runs its definition, and every
    -- relation runs the policies a read applies and its index, constraint, statistics and
    -- partition key code. A materialized view runs none of its definition when read.
    SELECT 'pg_class'::regclass::oid, i.inhrelid, true, r.invoker, true FROM pg_inherits i
      WHERE r.relation AND r.down AND i.inhparent=r.objid
    UNION ALL
    SELECT 'pg_rewrite'::regclass::oid, w.oid, false, false, false
      FROM pg_rewrite w JOIN pg_class c ON c.oid=w.ev_class
      WHERE r.relation AND w.ev_class=r.objid AND w.ev_type='1' AND c.relkind='v'
    UNION ALL
    SELECT 'pg_policy'::regclass::oid, p.oid, false, r.invoker, false
      FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
      WHERE r.relation AND p.polrelid=r.objid AND c.relrowsecurity
        AND (p.polcmd IN ('r','*') OR $1::jsonb->'read' IS DISTINCT FROM 'true'::jsonb)
        AND (NOT r.invoker OR row_security_active(c.oid) AND (0=ANY(p.polroles)
          OR EXISTS (SELECT FROM unnest(p.polroles) g WHERE pg_has_role(g,'USAGE'))))
    UNION ALL
    SELECT 'pg_class'::regclass::oid, i.indexrelid, false, r.invoker, false FROM pg_index i
      WHERE r.relation AND i.indrelid=r.objid
    UNION ALL
    SELECT 'pg_constraint'::regclass::oid, k.oid, false, r.invoker, false FROM pg_constraint k
      WHERE r.relation AND k.conrelid=r.objid
    UNION ALL
    SELECT 'pg_statistic_ext'::regclass::oid, s.oid, false, r.invoker, false
      FROM pg_statistic_ext s WHERE r.relation AND s.stxrelid=r.objid
    UNION ALL
    -- Code runs the routines, operators and types it uses. View definitions and policies
    -- also read relations, and a partition key sorts its bounds with its operator classes.
    SELECT d.refclassid, d.refobjid, d.refclassid='pg_class'::regclass, r.invoker, true
    FROM pg_depend d WHERE d.classid=r.classid AND d.objid=r.objid
      AND (d.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
        OR d.refclassid='pg_type'::regclass AND NOT r.relation
        OR d.refclassid='pg_opclass'::regclass AND r.relation
        OR d.refclassid='pg_class'::regclass
          AND r.classid IN ('pg_rewrite'::regclass, 'pg_policy'::regclass))
    UNION ALL
    SELECT 'pg_proc'::regclass::oid, o.oprcode::oid, false, r.invoker, false FROM pg_operator o
      WHERE r.classid='pg_operator'::regclass AND o.oid=r.objid
    UNION ALL
    SELECT x.classid, x.objid, false, r.invoker, false FROM pg_opclass o CROSS JOIN LATERAL (
      SELECT 'pg_proc'::regclass::oid, p.amproc::oid FROM pg_amproc p WHERE p.amprocfamily=o.opcfamily
      UNION ALL
      SELECT 'pg_operator'::regclass::oid, a.amopopr FROM pg_amop a WHERE a.amopfamily=o.opcfamily
    ) x(classid, objid) WHERE r.classid='pg_opclass'::regclass AND o.oid=r.objid
    UNION ALL
    -- A type runs its I/O routines, a domain its constraints, and a composite or range type
    -- the code of the types and routines it is made of.
    SELECT 'pg_constraint'::regclass::oid, k.oid, false, r.invoker, false FROM pg_constraint k
      WHERE r.classid='pg_type'::regclass AND k.contypid=r.objid
    UNION ALL
    SELECT x.classid, x.objid, false, r.invoker, false FROM pg_type t CROSS JOIN LATERAL (
      VALUES ('pg_type'::regclass::oid, t.typbasetype), ('pg_type'::regclass::oid, t.typelem),
        ('pg_proc'::regclass::oid, t.typinput::oid), ('pg_proc'::regclass::oid, t.typoutput::oid)
      UNION ALL
      SELECT 'pg_type'::regclass::oid, a.atttypid FROM pg_attribute a
        WHERE a.attrelid=t.typrelid AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL
      SELECT v.classid, v.objid FROM pg_range g CROSS JOIN LATERAL (VALUES
        ('pg_type'::regclass::oid, g.rngsubtype), ('pg_opclass'::regclass::oid, g.rngsubopc),
        ('pg_proc'::regclass::oid, g.rngcanonical::oid), ('pg_proc'::regclass::oid, g.rngsubdiff::oid)
      ) v(classid, objid) WHERE g.rngtypid=t.oid
    ) x(classid, objid) WHERE r.classid='pg_type'::regclass AND t.oid=r.objid AND x.objid<>0
  ) n(classid, objid, relation, invoker, down)
), unchecked AS (
  -- PostgreSQL records no dependency on pinned built-ins, so these are all added
  -- routines and operators, whose code no check can vouch for.
  SELECT p.oid, format('%I.%I', n.nspname, p.proname) AS qualified
  FROM runs r JOIN pg_proc p ON r.classid='pg_proc'::regclass AND p.oid=r.objid
  JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE p.oid>=16384 OR p.pronamespace<>'pg_catalog'::regnamespace OR EXISTS (
    SELECT FROM pg_depend e WHERE e.classid='pg_proc'::regclass AND e.objid=p.oid AND e.deptype='e')
  UNION ALL
  SELECT o.oid, NULL FROM runs r JOIN pg_operator o ON r.classid='pg_operator'::regclass
    AND o.oid=r.objid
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
