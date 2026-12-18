CREATE SCHEMA permission_fixtures;
CREATE VIEW permission_fixtures.visible AS SELECT id FROM public.users WHERE phone IS NOT NULL;
CREATE VIEW permission_fixtures.people AS SELECT u AS person FROM public.users u;
CREATE TABLE permission_fixtures.parent (id int) PARTITION BY LIST (id);
CREATE TABLE permission_fixtures.child PARTITION OF permission_fixtures.parent DEFAULT;
