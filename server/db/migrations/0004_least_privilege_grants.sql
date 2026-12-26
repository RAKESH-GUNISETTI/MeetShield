-- Least-privilege grants applied after domain and Better Auth tables exist.
-- Safe and idempotent in both standalone PostgreSQL clusters and local PGlite test instances.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_app') THEN
    GRANT USAGE ON SCHEMA public TO meetshield_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO meetshield_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO meetshield_app;
    -- Application role may append audit logs, never alter or remove them.
    REVOKE UPDATE, DELETE ON public.audit_events FROM meetshield_app;
    -- Application role must not alter migration bookkeeping.
    REVOKE INSERT, UPDATE, DELETE ON public.schema_migrations FROM meetshield_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_readonly') THEN
    GRANT USAGE ON SCHEMA public TO meetshield_readonly;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO meetshield_readonly;
    -- Protect session tokens, auth secrets, and verification codes from read-only inspection accounts.
    REVOKE SELECT ON public."session", public."account", public."verification" FROM meetshield_readonly;

    -- Allow the read-only DBA inspection role to read domain tables directly in DBeaver
    -- without altering application-role owner-scoped RLS isolation.
    DROP POLICY IF EXISTS profiles_readonly_select ON public.profiles;
    CREATE POLICY profiles_readonly_select ON public.profiles FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS cases_readonly_select ON public.cases;
    CREATE POLICY cases_readonly_select ON public.cases FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS forensic_reports_readonly_select ON public.forensic_reports;
    CREATE POLICY forensic_reports_readonly_select ON public.forensic_reports FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS evidence_metadata_readonly_select ON public.evidence_metadata_records;
    CREATE POLICY evidence_metadata_readonly_select ON public.evidence_metadata_records FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS review_decisions_readonly_select ON public.review_decisions;
    CREATE POLICY review_decisions_readonly_select ON public.review_decisions FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS retention_policies_readonly_select ON public.retention_policies;
    CREATE POLICY retention_policies_readonly_select ON public.retention_policies FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS audit_events_readonly_select ON public.audit_events;
    CREATE POLICY audit_events_readonly_select ON public.audit_events FOR SELECT TO meetshield_readonly USING (true);
    DROP POLICY IF EXISTS media_assets_readonly_select ON public.media_assets;
    CREATE POLICY media_assets_readonly_select ON public.media_assets FOR SELECT TO meetshield_readonly USING (true);
  END IF;
END
$$;
