-- Phase 3 Migration 0003: Private filesystem/object storage metadata, persistent background job queue,
-- and resumable Supabase-to-PostgreSQL import checkpoint tracking.

CREATE TABLE IF NOT EXISTS public.media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES public.cases (id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  storage_backend TEXT NOT NULL CHECK (storage_backend IN ('local_fs', 's3')),
  storage_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL CHECK (pg_catalog.char_length(original_name) BETWEEN 1 AND 260),
  mime_type TEXT NOT NULL CHECK (pg_catalog.char_length(mime_type) BETWEEN 1 AND 120),
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  scan_status TEXT NOT NULL CHECK (scan_status IN ('CLEAN', 'QUARANTINED', 'REJECTED')),
  retention_state TEXT NOT NULL DEFAULT 'RETAINED'
    CHECK (retention_state IN ('RETAINED', 'PENDING_PURGE', 'PURGED')),
  purged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_assets_case_state_idx
  ON public.media_assets (case_id, retention_state, created_at DESC);

DROP TRIGGER IF EXISTS media_assets_touch_updated_at ON public.media_assets;
CREATE TRIGGER media_assets_touch_updated_at
BEFORE UPDATE ON public.media_assets
FOR EACH ROW EXECUTE FUNCTION public.meetshield_touch_updated_at();

ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_assets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS media_assets_owner_policy ON public.media_assets;
CREATE POLICY media_assets_owner_policy ON public.media_assets
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

CREATE TABLE IF NOT EXISTS public.background_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type TEXT NOT NULL CHECK (
    job_type IN (
      'retention.expiry_scan',
      'retention.purge_artifact',
      'storage.consistency_check',
      'backup.orchestrate'
    )
  ),
  idempotency_key TEXT UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'DEAD_LETTER', 'SKIPPED')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS background_jobs_poll_idx
  ON public.background_jobs (status, run_after)
  WHERE status IN ('PENDING', 'FAILED');

DROP TRIGGER IF EXISTS background_jobs_touch_updated_at ON public.background_jobs;
CREATE TRIGGER background_jobs_touch_updated_at
BEFORE UPDATE ON public.background_jobs
FOR EACH ROW EXECUTE FUNCTION public.meetshield_touch_updated_at();

CREATE TABLE IF NOT EXISTS public.import_reconciliation_runs (
  run_id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  dry_run BOOLEAN NOT NULL,
  summary JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
