-- Code a read can run without naming it, for the native Auto mode checks. Synthetic only.
CREATE SCHEMA code_fixtures;
CREATE FUNCTION code_fixtures.tenant() RETURNS int STABLE LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION code_fixtures.always() RETURNS boolean IMMUTABLE LANGUAGE sql AS 'SELECT true';
CREATE VIEW code_fixtures.plain AS SELECT id FROM public.users;
CREATE VIEW code_fixtures.computed AS SELECT id, code_fixtures.tenant() AS tenant FROM public.users;
CREATE VIEW code_fixtures.sampled AS SELECT id FROM public.users WHERE random() < 2;
CREATE TABLE code_fixtures.notes (id int, tenant int);
INSERT INTO code_fixtures.notes VALUES (1, 1), (2, 2);
ALTER TABLE code_fixtures.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY by_tenant ON code_fixtures.notes USING (tenant = code_fixtures.tenant());
CREATE VIEW code_fixtures.note_ids AS SELECT id FROM code_fixtures.notes;
CREATE TABLE code_fixtures.indexed (id int);
CREATE INDEX indexed_partial ON code_fixtures.indexed (id) WHERE code_fixtures.always();
CREATE TABLE code_fixtures.checked (id int CHECK (code_fixtures.always()));
GRANT USAGE ON SCHEMA code_fixtures TO permission_view_reader;
GRANT SELECT ON code_fixtures.notes TO permission_view_reader;
CREATE FUNCTION code_fixtures.shift() RETURNS int IMMUTABLE LANGUAGE sql AS 'SELECT 0';
CREATE ROLE code_fixtures_other NOLOGIN;
CREATE TABLE code_fixtures.writes (id int);
INSERT INTO code_fixtures.writes VALUES (1);
ALTER TABLE code_fixtures.writes ENABLE ROW LEVEL SECURITY;
CREATE POLICY readable ON code_fixtures.writes FOR SELECT USING (true);
CREATE POLICY inserts ON code_fixtures.writes FOR INSERT WITH CHECK (code_fixtures.always());
CREATE POLICY others ON code_fixtures.writes FOR SELECT TO code_fixtures_other
  USING (code_fixtures.always());
CREATE TABLE code_fixtures.members (id int);
INSERT INTO code_fixtures.members VALUES (1);
ALTER TABLE code_fixtures.members ENABLE ROW LEVEL SECURITY;
CREATE POLICY by_tenant ON code_fixtures.members USING (id = code_fixtures.tenant());
CREATE TABLE code_fixtures.docs (id int);
ALTER TABLE code_fixtures.docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY members_only ON code_fixtures.docs USING (id IN (SELECT id FROM code_fixtures.members));
CREATE TABLE code_fixtures.listed (id int);
ALTER TABLE code_fixtures.listed ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_view ON code_fixtures.listed
  USING (id IN (SELECT id FROM code_fixtures.computed));
CREATE TABLE code_fixtures.parted (id int) PARTITION BY RANGE ((id + code_fixtures.shift()));
CREATE TABLE code_fixtures.parted_all PARTITION OF code_fixtures.parted
  FOR VALUES FROM (MINVALUE) TO (MAXVALUE);
CREATE TABLE code_fixtures.measured (id int);
CREATE STATISTICS code_fixtures.measured_shift ON (id + code_fixtures.shift())
  FROM code_fixtures.measured;
CREATE DOMAIN code_fixtures.flagged AS int CHECK (code_fixtures.always());
CREATE VIEW code_fixtures.casted AS SELECT (id::code_fixtures.flagged)::int AS id FROM public.users;
GRANT SELECT ON code_fixtures.writes, code_fixtures.members, code_fixtures.docs,
  code_fixtures.listed TO permission_view_reader;
CREATE TABLE code_fixtures.regions (id int);
INSERT INTO code_fixtures.regions VALUES (1);
CREATE VIEW code_fixtures.region_ids AS SELECT id FROM code_fixtures.regions;
CREATE TABLE code_fixtures.tenants (id int) PARTITION BY LIST (id);
CREATE TABLE code_fixtures.tenants_one PARTITION OF code_fixtures.tenants FOR VALUES IN (1);
CREATE INDEX tenants_one_shifted ON code_fixtures.tenants_one ((id + code_fixtures.shift()));
CREATE TABLE code_fixtures.shared (id int);
ALTER TABLE code_fixtures.shared ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_only ON code_fixtures.shared USING (id IN (SELECT id FROM code_fixtures.tenants));
CREATE TYPE code_fixtures.pair AS (v code_fixtures.flagged);
CREATE VIEW code_fixtures.paired AS
  SELECT ((jsonb_populate_record(NULL::code_fixtures.pair, '{"v": 1}')).v)::int AS v FROM public.users;
CREATE FUNCTION code_fixtures.compare(int, int) RETURNS int IMMUTABLE LANGUAGE sql
  AS 'SELECT btint4cmp($1, $2)';
CREATE OPERATOR CLASS code_fixtures.int_order FOR TYPE int USING btree AS
  OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
  FUNCTION 1 code_fixtures.compare(int, int);
CREATE TABLE code_fixtures.ordered (id int) PARTITION BY RANGE (id code_fixtures.int_order);
CREATE TABLE code_fixtures.ordered_low PARTITION OF code_fixtures.ordered FOR VALUES FROM (0) TO (10);
CREATE TABLE code_fixtures.validated (id int CHECK (code_fixtures.always()));
CREATE MATERIALIZED VIEW code_fixtures.snapshot AS SELECT id FROM code_fixtures.validated;
CREATE ROLE code_fixtures_group NOLOGIN;
GRANT code_fixtures_group TO permission_view_reader;
CREATE TABLE code_fixtures.grouped (id int);
ALTER TABLE code_fixtures.grouped ENABLE ROW LEVEL SECURITY;
CREATE POLICY for_group ON code_fixtures.grouped FOR SELECT TO code_fixtures_group
  USING (code_fixtures.always());
GRANT SELECT ON code_fixtures.region_ids, code_fixtures.shared, code_fixtures.grouped
  TO permission_view_reader;
