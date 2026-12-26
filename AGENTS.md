# AGENTS.md — MeetShield Evidence Vault

Repository-wide engineering rules for AI coding agents and contributors.

## Architecture

- **PostgreSQL only.** PostgreSQL is the sole backend database and private artifact store (`public.media_artifact_blobs` BYTEA with `FORCE RLS`, SHA-256 verification, and a 10 MiB hard cap). Do not reintroduce Supabase, Lovable Cloud, S3, Docker, or local-filesystem artifact storage.
- **Browser-local media analysis.** Raw meeting recordings, camera/mic/screen streams, decoded video frames, audio buffers, facial observations, and embeddings must remain strictly in the browser and never be uploaded to PostgreSQL or remote APIs.
- **Authentication & RBAC.** Use Better Auth backed by PostgreSQL (email/password + optional Google OAuth). Always derive roles authoritatively from `public."user"."role"` on the server; enforce owner-scoped RLS and append-only `public.audit_events`.
- **Scientific honesty.** Do not fabricate accuracy claims, confidence verdicts, identity recognition, speaker matching, or authenticity/fraud/manipulation conclusions. Phase 1 reports remain `INCONCLUSIVE`. `public/models/community-forensics-vit-int8.onnx` is an INT8 inference-only model and cannot be directly fine-tuned.
- **Preserved assets & licenses.** Keep `public/models/`, `public/ort-wasm/`, `public/mediapipe-wasm/`, and unmodified LGPL-2.1 `public/libav/avbridge/` together with their license notices.

## Git & Verification Rules

- Never commit, stage, push, reset, clean, stash, or overwrite unrelated user changes.
- Never read/print/commit secrets from `.env.local`.
- Run `npm run quality:all` before declaring major changes complete.
