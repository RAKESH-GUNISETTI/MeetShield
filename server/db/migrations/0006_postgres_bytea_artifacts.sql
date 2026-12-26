-- Migration 0006: PostgreSQL-only private artifact storage via owner-scoped BYTEA blobs.
-- Removes runtime dependence on external object storage (S3) and local server filesystems.
-- Raw meeting recordings, decoded face images, audio buffers, embeddings, and identity
-- data remain strictly browser-local and must never be written to this table.

ALTER TABLE public.media_assets
  DROP CONSTRAINT IF EXISTS media_assets_storage_backend_check;

ALTER TABLE public.media_assets
  ADD CONSTRAINT media_assets_storage_backend_check
  CHECK (storage_backend = 'postgres_bytea');

-- Bounded private binary blobs tied strictly to an approved retained media_assets row.
-- Size is capped at 10 MiB at the database layer (configurable lower by application env)
-- to protect PostgreSQL memory and Vercel/serverless free-tier storage budgets.
CREATE TABLE IF NOT EXISTS public.media_artifact_blobs (
  storage_key TEXT PRIMARY KEY REFERENCES public.media_assets (storage_key) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES public."user" ("id") ON DELETE RESTRICT,
  content_bytea BYTEA NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream'
    CHECK (pg_catalog.char_length(mime_type) BETWEEN 1 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (octet_length(content_bytea) = size_bytes)
);

CREATE INDEX IF NOT EXISTS media_artifact_blobs_owner_idx
  ON public.media_artifact_blobs (owner_id, created_at DESC);

ALTER TABLE public.media_artifact_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_artifact_blobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS media_artifact_blobs_owner_policy ON public.media_artifact_blobs;
CREATE POLICY media_artifact_blobs_owner_policy ON public.media_artifact_blobs
  USING (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  )
  WITH CHECK (
    pg_catalog.current_setting('app.bypass_rls', true) = 'true'
    OR owner_id = public.meetshield_current_user_id()
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.media_artifact_blobs TO meetshield_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_readonly') THEN
    -- Read-only DBA accounts may inspect metadata in media_assets, never raw retained blobs.
    REVOKE ALL ON public.media_artifact_blobs FROM meetshield_readonly;
  END IF;
END
$$;
