-- Phase 2 Migration 0002: Independent MeetShield domain tables, RLS defense-in-depth, and append-only audits.

CREATE OR REPLACE FUNCTION public.meetshield_current_user_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_user_id', true), '');
$$;

CREATE OR REPLACE FUNCTION public.meetshield_current_user_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_user_role', true), '');
$$;

CREATE OR REPLACE FUNCTION public.meetshield_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

CREATE TABLE IF NOT EXISTS public.profiles (
  id TEXT PRIMARY KEY REFERENCES public."user" ("id") ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'Investigator'
    CHECK (pg_catalog.char_length(pg_catalog.btrim(display_name)) BETWEEN 1 AND 80),
  avatar_path TEXT,
  job_title TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(job_title) <= 80),
  department TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(department) <= 80),
  organization TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(organization) <= 100),
  phone TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(phone) <= 32),
  bio TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(bio) <= 500),
  preferences JSONB NOT NULL DEFAULT '{
    "theme": "dark",
    "language": "en",
    "timezone": "UTC",
    "notifications": {
      "caseStatusChanges": true,
      "highRiskAlerts": true,
      "retentionExpiryWarnings": true,
      "reviewEscalations": true
    }
  }'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  title TEXT NOT NULL
    CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 160),
  source_context TEXT NOT NULL DEFAULT ''
    CHECK (pg_catalog.char_length(source_context) <= 4000),
  status TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'ANALYZING', 'PENDING_REVIEW', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cases_owner_updated_idx ON public.cases (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS cases_owner_status_idx ON public.cases (owner_id, status);

CREATE TABLE IF NOT EXISTS public.forensic_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  report_id TEXT NOT NULL,
  file_name TEXT NOT NULL CHECK (pg_catalog.char_length(file_name) BETWEEN 1 AND 260),
  mime_type TEXT NOT NULL CHECK (pg_catalog.char_length(mime_type) BETWEEN 1 AND 120),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  outcome TEXT NOT NULL CHECK (outcome = 'INCONCLUSIVE'),
  report_payload JSONB NOT NULL,
  evidence_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  analyzed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (case_id, report_id)
);

CREATE INDEX IF NOT EXISTS forensic_reports_case_created_idx
  ON public.forensic_reports (case_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.evidence_metadata_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  forensic_report_pk UUID NOT NULL REFERENCES public.forensic_reports (id) ON DELETE CASCADE,
  case_id UUID NOT NULL REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  evidence_id TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  branch TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  quality_status TEXT NOT NULL,
  method_id TEXT NOT NULL,
  method_version TEXT NOT NULL,
  evaluation_status TEXT NOT NULL,
  start_sec DOUBLE PRECISION,
  end_sec DOUBLE PRECISION,
  summary TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (forensic_report_pk, evidence_id)
);

CREATE INDEX IF NOT EXISTS evidence_metadata_case_idx
  ON public.evidence_metadata_records (case_id, branch, status);

CREATE TABLE IF NOT EXISTS public.review_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  reviewer_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  reviewer_name TEXT NOT NULL,
  reviewer_role TEXT NOT NULL
    CHECK (reviewer_role IN ('ADMIN', 'LEAD_INVESTIGATOR', 'REVIEWER', 'ANALYST')),
  decision TEXT NOT NULL CHECK (decision IN ('APPROVE', 'REJECT', 'FLAG', 'ESCALATE')),
  comment TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(comment) <= 2000),
  reason_code TEXT NOT NULL DEFAULT 'FORENSIC_REVIEW'
    CHECK (pg_catalog.char_length(reason_code) <= 64),
  previous_status TEXT NOT NULL,
  next_status TEXT NOT NULL CHECK (next_status IN ('OPEN', 'ANALYZING', 'PENDING_REVIEW', 'CLOSED')),
  report_sha256 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS review_decisions_case_created_idx
  ON public.review_decisions (case_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.retention_policies (
  case_id UUID PRIMARY KEY REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  policy TEXT NOT NULL DEFAULT 'ZERO_RETENTION'
    CHECK (policy IN ('ZERO_RETENTION', '30_DAYS', '90_DAYS', '1_YEAR', 'LEGAL_HOLD')),
  legal_hold_reason TEXT NOT NULL DEFAULT ''
    CHECK (pg_catalog.char_length(legal_hold_reason) <= 500),
  expires_at TIMESTAMPTZ,
  auto_purged_at TIMESTAMPTZ,
  updated_by TEXT REFERENCES public."user" ("id") ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS retention_policies_expiry_idx
  ON public.retention_policies (expires_at)
  WHERE expires_at IS NOT NULL AND auto_purged_at IS NULL AND policy <> 'LEGAL_HOLD';

CREATE TABLE IF NOT EXISTS public.audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT,
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT 'SYSTEM',
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_events_case_created_idx
  ON public.audit_events (case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_type_created_idx
  ON public.audit_events (event_type, created_at DESC);

-- Protect case status transitions from direct updates outside authorized workflow transitions.
CREATE OR REPLACE FUNCTION public.meetshield_protect_case_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND pg_catalog.current_setting('app.allow_status_transition', true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Direct case status transitions require an authorized workflow operation'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Enforce append-only immutability on audit_events.
CREATE OR REPLACE FUNCTION public.meetshield_prevent_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'audit_events records are immutable and cannot be updated or deleted'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS profiles_touch_updated_at ON public.profiles;
CREATE TRIGGER profiles_touch_updated_at
BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.meetshield_touch_updated_at();

DROP TRIGGER IF EXISTS cases_touch_updated_at ON public.cases;
CREATE TRIGGER cases_touch_updated_at
BEFORE UPDATE ON public.cases
FOR EACH ROW EXECUTE FUNCTION public.meetshield_touch_updated_at();

DROP TRIGGER IF EXISTS cases_protect_status ON public.cases;
CREATE TRIGGER cases_protect_status
BEFORE UPDATE ON public.cases
FOR EACH ROW EXECUTE FUNCTION public.meetshield_protect_case_status();

DROP TRIGGER IF EXISTS retention_policies_touch_updated_at ON public.retention_policies;
CREATE TRIGGER retention_policies_touch_updated_at
BEFORE UPDATE ON public.retention_policies
FOR EACH ROW EXECUTE FUNCTION public.meetshield_touch_updated_at();

DROP TRIGGER IF EXISTS audit_events_immutable_update ON public.audit_events;
CREATE TRIGGER audit_events_immutable_update
BEFORE UPDATE OR DELETE ON public.audit_events
FOR EACH ROW EXECUTE FUNCTION public.meetshield_prevent_audit_mutation();

-- Defense-in-depth Row-Level Security keyed to session-scoped GUC app.current_user_id.
-- Note: Administrative import/worker transactions set app.bypass_rls = 'true'.
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cases FORCE ROW LEVEL SECURITY;
ALTER TABLE public.forensic_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forensic_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_metadata_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_metadata_records FORCE ROW LEVEL SECURITY;
ALTER TABLE public.review_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retention_policies FORCE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS profiles_owner_policy ON public.profiles;
CREATE POLICY profiles_owner_policy ON public.profiles
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS cases_owner_policy ON public.cases;
CREATE POLICY cases_owner_policy ON public.cases
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS forensic_reports_owner_policy ON public.forensic_reports;
CREATE POLICY forensic_reports_owner_policy ON public.forensic_reports
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS evidence_metadata_owner_policy ON public.evidence_metadata_records;
CREATE POLICY evidence_metadata_owner_policy ON public.evidence_metadata_records
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS review_decisions_owner_policy ON public.review_decisions;
CREATE POLICY review_decisions_owner_policy ON public.review_decisions
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS retention_policies_owner_policy ON public.retention_policies;
CREATE POLICY retention_policies_owner_policy ON public.retention_policies
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DROP POLICY IF EXISTS audit_events_owner_policy ON public.audit_events;
CREATE POLICY audit_events_owner_policy ON public.audit_events
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
    OR EXISTS (
      SELECT 1 FROM public.cases c
      WHERE c.id = audit_events.case_id
        AND c.owner_id = public.meetshield_current_user_id()
    )
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );
