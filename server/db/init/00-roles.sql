-- Manual role bootstrap template (table grants/revokes run in 0004_least_privilege_grants.sql).
-- Replace both placeholder passwords with strong unique values before executing on a fresh cluster.
-- Managed PostgreSQL (e.g., Neon Free): run this script in the SQL Editor or via psql as the
-- database owner (e.g., neondb_owner) so meetshield_app is created WITHOUT neon_superuser /
-- admin privileges, then run migrations as that owner via MEETSHIELD_MIGRATION_DATABASE_URL.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_app') THEN
    CREATE ROLE meetshield_app LOGIN PASSWORD 'REPLACE_ME_APP_PASSWORD'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_readonly') THEN
    CREATE ROLE meetshield_readonly LOGIN PASSWORD 'REPLACE_ME_READONLY_PASSWORD'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO meetshield_app, meetshield_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO meetshield_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO meetshield_app;
