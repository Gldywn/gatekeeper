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
