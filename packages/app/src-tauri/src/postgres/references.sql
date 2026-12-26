-- Resolve the original search path without planning the proposed statement.
, sources AS (
  SELECT q.pos-1 AS source_id, r.oid, r.nspname, q.name,
    ARRAY(SELECT a.attname::text FROM pg_attribute a
          WHERE a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns
  FROM ROWS FROM (jsonb_to_recordset($1::jsonb->'sources') AS (name text, schema text))
    WITH ORDINALITY AS q(name,schema,pos)
  LEFT JOIN LATERAL (
    SELECT c.oid, n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN jsonb_array_elements_text($1::jsonb->'path') WITH ORDINALITY p(name,pos)
      ON p.name=n.nspname::text
    WHERE c.relname::text=q.name AND (q.schema=n.nspname::text OR q.schema IS NULL AND p.pos IS NOT NULL)
    ORDER BY p.pos LIMIT 1
  ) r ON true
), touched(oid,col,direction,origin) AS (
  -- Keep the source occurrence through inheritance. A view dependency always
  -- counts, independently of the columns requested from the view.
  SELECT oid,NULL::text COLLATE "C",0,source_id FROM sources
  UNION
  -- Inheritance preserves column identity. View dependencies come from
  -- the whole definition and can hold a read even for a row-only source.
  SELECT link.oid, link.col, link.direction, CASE WHEN link.direction<>0 THEN t.origin END FROM touched t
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
  SELECT oid,array_agg(DISTINCT origin) FILTER (WHERE origin IS NOT NULL) AS origins,
    array_agg(DISTINCT col) FILTER (WHERE origin IS NULL) AS dependencies
  FROM touched GROUP BY oid
), targets AS (
  -- A wide partition tree can have many more columns than the statement uses.
  SELECT n.nspname AS schema,c.relname AS "table",t.origins,t.dependencies,
    ARRAY(SELECT a.attname FROM readable_columns a WHERE a.attrelid=r.oid) AS editable
  FROM resolved t JOIN pg_class c ON c.oid=t.oid JOIN pg_namespace n ON n.oid=c.relnamespace
  LEFT JOIN readable r ON r.oid=c.oid
  LIMIT 32769
)
SELECT json_build_object(
  -- Auto mode reads only data stored in this database: an ordinary or partitioned table, a
  -- materialized view, or a sequence, whose one row is stored here and runs nothing when read.
  -- Any other kind waits, one PostgreSQL adds later included. The partitions and children of
  -- what the read names count, even under ONLY, which the plan does not carry. Ancestors do
  -- not: the read never scans them.
  'outside', coalesce((SELECT json_build_object('name', format('%I.%I', n.nspname, c.relname),
      'kind', CASE c.relkind WHEN 'v' THEN 'view' WHEN 'f' THEN 'foreign' END)
    FROM touched t JOIN pg_class c ON c.oid=t.oid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE t.origin IS NOT NULL AND t.direction>=0 AND c.relkind NOT IN ('r','p','m','S')
    ORDER BY t.origin,t.direction,t.oid LIMIT 1), 'false'::json),
  'unresolved', EXISTS (SELECT FROM sources WHERE oid IS NULL)
    -- Some system views have no recorded dependencies on pinned objects.
    OR EXISTS (SELECT FROM touched t JOIN pg_class c ON c.oid=t.oid WHERE c.relkind='v'
      AND NOT EXISTS (SELECT FROM pg_rewrite w JOIN pg_depend d ON d.objid=w.oid
        AND d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
        WHERE w.ev_class=c.oid AND w.ev_type='1' AND d.refobjid<>c.oid)),
  'sources',coalesce((SELECT json_agg(s ORDER BY source_id) FROM sources s),'[]'::json),
  'targets',coalesce((SELECT json_agg(t) FROM targets t),'[]'::json)
)
