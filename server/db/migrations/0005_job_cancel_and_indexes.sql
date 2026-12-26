-- Forward Migration 0005: Add CANCELLED background job status, operational indexes,
-- and safe job lifecycle query support.

ALTER TABLE public.background_jobs
  DROP CONSTRAINT IF EXISTS background_jobs_status_check;

ALTER TABLE public.background_jobs
  ADD CONSTRAINT background_jobs_status_check
  CHECK (
    status IN (
      'PENDING',
      'RUNNING',
      'SUCCEEDED',
      'FAILED',
      'DEAD_LETTER',
      'SKIPPED',
      'CANCELLED'
    )
  );

CREATE INDEX IF NOT EXISTS background_jobs_created_idx
  ON public.background_jobs (created_at DESC);

CREATE INDEX IF NOT EXISTS audit_events_owner_created_idx
  ON public.audit_events (owner_id, created_at DESC);
