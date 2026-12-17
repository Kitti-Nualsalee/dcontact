-- role the Platform API uses to manage trunks, numbers and tenant ceilings (#1194), needs the psql
-- variable platform_password (never put the password in the repo; \set it over stdin, because psql -v shows it in ps,
-- see infra/solo/data/psql-set.sh); run as a superuser or the database owner, after schema.sql
-- the role cannot write edge_change: the audit trigger writes it as the function owner
SELECT 'CREATE ROLE voice_edge_platform LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'voice_edge_platform') \gexec
ALTER ROLE voice_edge_platform WITH LOGIN PASSWORD :'platform_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
SELECT format('GRANT CONNECT ON DATABASE %I TO voice_edge_platform', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO voice_edge_platform;
GRANT SELECT, INSERT, UPDATE ON tenant_edge, trunk TO voice_edge_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON number TO voice_edge_platform;
GRANT DELETE ON trunk TO voice_edge_platform;
GRANT SELECT ON edge_change TO voice_edge_platform;
