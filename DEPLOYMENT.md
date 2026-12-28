# MeetShield Evidence Vault — Production Deployment Guide (Vercel + Neon Free)

This guide walks step by step through deploying **MeetShield Evidence Vault** from the `main` branch of `https://github.com/RAKESH-GUNISETTI/MeetShield.git` to **Vercel** backed by a **fresh managed PostgreSQL database on Neon Free**.

> **Fresh Database Policy:** Production starts with an empty schema initialized by `server/db/init/00-roles.sql` and migrations `0001`–`0006`. Do **not** import or migrate local development records, users, cases, or evidence.
>
> **Current Live Production Topology (verified via `/api/health` on `https://meetshield-ai.vercel.app`):**
>
> - **Vercel project:** `https://meetshield-ai.vercel.app` (`main` branch, function region `sin1`, `nodejs24.x`, `poolMaxConnections: 1`, `serverlessMode: true`)
> - **Neon project / branch / database:** `meetshield-production` / `production` / dedicated `meetshield` database (`database: "ok"`, `storageBackend: "postgres_bytea"`)
> - **Roles:** `meetshield_app` (pooled runtime `DATABASE_URL`) and `meetshield_readonly` (read-only DBA inspection), both non-superuser with login enabled
> - **Live feature flags observed on `/api/health`:** `authConfigured: true`, `googleOAuthConfigured: true`, `emailRecoveryConfigured: false`, `emailVerificationConfigured: false` (added in hardening), `cronEndpointConfigured: false`, `retentionDeletionEnabled: false`
> - **Remaining production setup:** Set `MEETSHIELD_CRON_SECRET` (or `CRON_SECRET`) on Vercel for `/api/cron/jobs`, rotate & configure Resend SMTP vars to enable email recovery & verification, and keep `MEETSHIELD_ENABLE_RETENTION_DELETION=false`.
> - **Security note on external QA test accounts:** If an external testing agent created test accounts or cases and printed their credentials, treat those credentials as exposed—disable or reset those accounts manually via an authorized database/admin action rather than reusing them. Never delete production data blindly without verifying ownership.

---

## 1. Architecture Overview

| Layer                 | Production Component                                            | Notes                                                                              |
| --------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **Web / SSR / API**   | **Vercel** (`nodejs24.x` via Nitro Build Output API v3)         | Built with `NITRO_PRESET=vercel npm run build:postgres`                            |
| **Database**          | **Neon Free PostgreSQL** (16+ / 17+ compatible)                 | Pooled `-pooler` URL at runtime; direct URL for migrations only                    |
| **Private Artifacts** | PostgreSQL `public.media_artifact_blobs` (`BYTEA`)              | `FORCE RLS`, SHA-256 verified, 10 MiB hard cap (no S3 / no local disk)             |
| **Media Analysis**    | **Strictly browser-local** (WASM + ONNX + MediaPipe + libav.js) | Raw videos, live streams, frames, and audio buffers never leave the user's browser |
| **Authentication**    | **Better Auth** backed by PostgreSQL                            | Email/password + optional Google OAuth + optional SMTP password reset              |
| **Scheduled Jobs**    | **Vercel Cron** (`GET /api/cron/jobs`)                          | Daily on Hobby Free (`0 3 * * *`); or external HTTPS cron caller                   |
| **Encrypted Backups** | **External persistent host / CI runner**                        | Never run `backup:create` on Vercel's ephemeral filesystem                         |

---

## 2. Database Compatibility Assessment: Neon Free

**Verdict: Compatible** for fresh production deployment on a free tier, with the operational limits listed below.

### Verified Compatibility Checks

| Requirement                                      | MeetShield Usage                                                                                                                                                                      | Neon Free Status                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| PostgreSQL version & extensions                  | Built-in `gen_random_uuid()`, `plpgsql`, `pg_catalog.*`; **zero** `CREATE EXTENSION` commands                                                                                         | Compatible                                                                                          |
| Superuser / system privileges                    | Migrations `0001`–`0006` use no `SUPERUSER`, `BYPASSRLS`, `ALTER SYSTEM`, or `pg_cron`                                                                                                | Compatible                                                                                          |
| Transaction-mode pooling (`-pooler` / PgBouncer) | `withAuthenticatedTransaction` / `withSystemTransaction` use transaction-local `set_config(..., true)` inside `BEGIN...COMMIT`; Better Auth/Kysely use standard parameterized queries | Compatible                                                                                          |
| Startup parameters                               | `server/db/pool.ts` automatically detects `-pooler` endpoints and uses client-side `query_timeout` instead of startup `statement_timeout`                                             | Compatible                                                                                          |
| DDL migrations (`0001`–`0006`)                   | Executed via `server/cli/migrate.ts`                                                                                                                                                  | Use Neon's **direct (non-pooled)** connection string in `MEETSHIELD_MIGRATION_DATABASE_URL`         |
| TLS / SSL verification                           | `server/db/pool.ts` defaults to `verify-full` for non-localhost URLs in `NODE_ENV=production` and strips duplicate `?sslmode=` params cleanly                                         | Compatible                                                                                          |
| Least-privilege roles (`00-roles.sql` + `0004`)  | Creates `meetshield_app` and `meetshield_readonly` with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`                                                                               | Compatible when created via SQL Editor/`psql` as `neondb_owner` (do **not** grant `neon_superuser`) |
| `FORCE RLS` & audit immutability                 | Enabled on all domain tables, `media_artifact_blobs`, and `audit_events`                                                                                                              | Compatible                                                                                          |

### Neon Free Operational Limits to Plan Around

- **Storage:** **1 GB** per project (20 GB across account). Because `public.media_artifact_blobs` allows up to 10 MiB per retained artifact, storing ~80–90 max-size blobs would fill 1 GB; lower `MEETSHIELD_MAX_ARTIFACT_BYTES` if desired (e.g., `2097152` = 2 MiB) or archive old artifacts promptly.
- **Compute:** **100 CU-hours/month** per project (autoscales up to 2 CU).
- **Scale-to-zero cold start:** Computes auto-suspend after **5 minutes of inactivity**. The first request after idle takes ~0.5–2 seconds while the DB wakes up (expected behavior).
- **Region selection:** Pick the AWS region **closest to your Vercel Function region** (for example, `aws-us-east-1` with Vercel `iad1`, or `aws-eu-central-1` with Vercel `fra1`) to minimize query latency.
- **Alternative if you ever outgrow Neon Free:** Any self-managed PostgreSQL 16+ cluster or managed provider offering TLS + direct/pooled URLs and `CREATEROLE` for the owner role works with zero code changes.

---

## 3. Pre-Deployment Security Actions

Before putting anything live:

1. **Rotate any credential ever pasted into chat/logs.** If you previously shared a Resend SMTP API key in chat or screenshots, revoke it in the Resend dashboard and generate a fresh key before entering it in Vercel.
2. **Verify `.env` and `.env.local` remain untracked.** Current `HEAD` (`369ff92`) tracks only `.env.example`; `.gitignore` ignores `.env` and `.env.*`. Note that older Git history (e.g., commit `02f8c31`) still contains legacy unused Supabase placeholder keys—untracking `.env` does not erase historical commits, so never put real secrets in Git-tracked files.
3. **Never commit `.env.local`, OAuth secrets, `BETTER_AUTH_SECRET`, or Neon connection strings.**

---

## 4. Step-by-Step: Provision Fresh Neon Free PostgreSQL

1. Create a free project in the Neon Console (PostgreSQL 16 or 17, AWS region matching your Vercel region).
2. Generate two strong unique passwords locally (never reuse the owner password):
   ```powershell
   node -e "console.log('APP:', require('crypto').randomBytes(24).toString('base64url')); console.log('RO:', require('crypto').randomBytes(24).toString('base64url'));"
   ```
3. In the Neon **SQL Editor** (connected as `neondb_owner`, using your **direct** database branch), run the contents of [`server/db/init/00-roles.sql`](server/db/init/00-roles.sql) with both `REPLACE_ME_*` passwords replaced:
   - Do **not** create `meetshield_app` through the Neon UI "Add Role" modal if it grants `neon_superuser`; creating it via SQL ensures `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT` and proper `FORCE RLS` enforcement.
4. Collect your two Neon connection strings from **Connect**:
   - **Direct (owner)** — for running migrations **once** from your computer or CI (**not** added to Vercel runtime):
     `postgresql://neondb_owner:<OWNER_PW>@<ep-id>.<region>.aws.neon.tech/neondb?sslmode=verify-full`
   - **Pooled (`meetshield_app`)** — for Vercel `DATABASE_URL` (**note `-pooler` in hostname**):
     `postgresql://meetshield_app:<APP_PW>@<ep-id>-pooler.<region>.aws.neon.tech/neondb?sslmode=verify-full`
5. Apply migrations from your local machine against the **fresh Neon direct endpoint**:
   ```powershell
   $env:MEETSHIELD_MIGRATION_DATABASE_URL = "postgresql://neondb_owner:<OWNER_PW>@<ep-id>.<region>.aws.neon.tech/neondb?sslmode=verify-full"
   npm run db:migrate:status
   npm run db:migrate
   npm run db:migrate:status
   Remove-Item Env:MEETSHIELD_MIGRATION_DATABASE_URL
   ```
   Confirm `applied` lists versions `0001` through `0006` in order.
6. Verify role isolation quickly via `psql` or Neon SQL Editor (connect as `meetshield_app`):
   - `SELECT current_user;` → `meetshield_app`
   - `SELECT * FROM public.cases;` (without setting `app.current_user_id`) → returns `0` rows (RLS active).
   - `DELETE FROM public.audit_events;` → fails with permission denied (`REVOKE UPDATE, DELETE`).
   - `INSERT INTO public.schema_migrations ...;` → fails with permission denied.

---

## 5. Exact Vercel Project Configuration

`vercel.json` is already committed in the repository root with:

- **Framework Preset:** `Other` (`"framework": null` in `vercel.json`)
- **Install Command:** `npm ci`
- **Build Command:** `NITRO_PRESET=vercel npm run build:postgres`
- **Output Directory:** _Leave default / empty_ (Nitro writes Build Output API v3 directly to `.vercel/output/`)
- **Node.js Version:** `24.x` (matches `.vc-config.json` emitted by Nitro)
- **Root Directory:** `.` (repository root)
- **Branch:** `main`
- **Static Asset Headers:** Long-lived caching + `nosniff` for `/models/*`, `/ort-wasm/*`, `/mediapipe-wasm/*`, and `/libav/avbridge/*` (plus `application/wasm` for `.wasm` files). CSP headers continue to be applied dynamically per request with nonces by `src/server.ts`.

---

## 6. Complete Environment Variable Reference

> Never store real values in Git. Set these in **Vercel Project Settings → Environment Variables**.

| Variable Name                                             | Requirement            | Vercel Scope                                | Purpose & Where to Obtain                                                                                               |
| --------------------------------------------------------- | ---------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                            | **Required**           | Production (separate branch/DB for Preview) | Neon **pooled** (`-pooler`) URL for least-privilege `meetshield_app` with `?sslmode=verify-full`                        |
| `BETTER_AUTH_SECRET`                                      | **Required**           | Production, Preview                         | Random 32+ char secret (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)                     |
| `BETTER_AUTH_URL`                                         | **Required**           | Production (required HTTPS non-localhost)   | Exact public origin with no trailing slash, e.g., `https://your-app.vercel.app` (enforced when `VERCEL_ENV=production`) |
| `MEETSHIELD_TRUSTED_ORIGINS`                              | Conditional            | Production, Preview                         | Comma-separated extra origins if using a custom domain alongside `*.vercel.app`                                         |
| `PGSSLMODE`                                               | Optional               | Production, Preview                         | Defaults to `verify-full` automatically for remote URLs in `NODE_ENV=production`                                        |
| `PGSSLROOTCERT`                                           | Optional               | Production, Preview                         | Inline PEM cert (`-----BEGIN CERTIFICATE-----...`) or local CA file path if using a private CA                          |
| `GOOGLE_CLIENT_ID`                                        | Conditional            | Production                                  | Google Cloud Console OAuth 2.0 Web Client ID (leave blank to hide Google button)                                        |
| `GOOGLE_CLIENT_SECRET`                                    | Conditional            | Production                                  | Matching Google OAuth client secret                                                                                     |
| `MEETSHIELD_EMAIL_TRANSPORT`                              | Conditional            | Production                                  | `none` (default), `smtp`, or `webhook` (`memory` is disabled in production)                                             |
| `MEETSHIELD_EMAIL_FROM`                                   | Conditional            | Production                                  | Verified sender email address (e.g., from Resend verified domain)                                                       |
| `MEETSHIELD_EMAIL_FROM_NAME`                              | Optional               | Production                                  | Display name, e.g., `MeetShield Evidence Vault`                                                                         |
| `MEETSHIELD_SMTP_HOST`                                    | Conditional            | Production                                  | SMTP server host (e.g., `smtp.resend.com`)                                                                              |
| `MEETSHIELD_SMTP_PORT`                                    | Conditional            | Production                                  | `465` (implicit TLS) or `587` (STARTTLS)                                                                                |
| `MEETSHIELD_SMTP_SECURE`                                  | Conditional            | Production                                  | `true` for port `465`; `false` for port `587`                                                                           |
| `MEETSHIELD_SMTP_USER`                                    | Conditional            | Production                                  | SMTP username (for Resend: `resend`)                                                                                    |
| `MEETSHIELD_SMTP_PASS`                                    | Conditional            | Production                                  | SMTP API key / password (use a rotated key!)                                                                            |
| `MEETSHIELD_EMAIL_WEBHOOK_URL`                            | Conditional            | Production                                  | HTTPS webhook endpoint when `MEETSHIELD_EMAIL_TRANSPORT=webhook`                                                        |
| `MEETSHIELD_EMAIL_WEBHOOK_TOKEN`                          | Conditional            | Production                                  | Optional Bearer token sent to email webhook                                                                             |
| `MEETSHIELD_CRON_SECRET`                                  | Conditional            | Production                                  | Bearer secret for `GET`/`POST /api/cron/jobs` (route also accepts Vercel's built-in `CRON_SECRET`)                      |
| `MEETSHIELD_CRON_MAX_JOBS`                                | Optional               | Production                                  | Default `5` (clamped `1–20`)                                                                                            |
| `MEETSHIELD_CRON_MAX_DURATION_MS`                         | Optional               | Production                                  | Default `8000` ms (clamped `1000–50000`)                                                                                |
| `MEETSHIELD_ENABLE_RETENTION_DELETION`                    | Safety gate            | Production                                  | **Keep `false`** until automated artifact purge policies are formally approved                                          |
| `MEETSHIELD_MAX_ARTIFACT_BYTES`                           | Optional               | Production                                  | Defaults to hard cap `10485760` (10 MiB); lower to conserve Neon Free 1 GB storage                                      |
| `PG_POOL_MAX`                                             | Optional               | Production                                  | Auto-defaults to `1` on Vercel (`serverlessMode: true`)                                                                 |
| `PG_IDLE_TIMEOUT_MS`                                      | Optional               | Production                                  | Auto-defaults to `5000` on Vercel                                                                                       |
| `PG_STATEMENT_TIMEOUT_MS`                                 | Optional               | Production                                  | Default `15000` ms (applied as `query_timeout` on pooled URLs)                                                          |
| `MEETSHIELD_MIGRATION_DATABASE_URL`                       | **CLI only**           | **Do NOT set in Vercel**                    | Neon **direct** owner URL used only by `npm run db:migrate`                                                             |
| `MEETSHIELD_BACKUP_ROOT` / `MEETSHIELD_BACKUP_PASSPHRASE` | **External host only** | **Do NOT set in Vercel**                    | Used only by `npm run backup:create` / `restore` on persistent storage                                                  |

> **Obsolete variables to ignore/remove:** Do **not** configure `MEETSHIELD_BACKEND`, `MEETSHIELD_STORAGE_ROOT`, `SUPABASE_*`, or `VITE_SUPABASE_*` in Vercel.

---

## 7. Authentication & Email Setup

### Google OAuth

1. In Google Cloud Console → **APIs & Services → Credentials**, edit your OAuth 2.0 Web Client.
2. Under **Authorized JavaScript origins**, add `https://<your-vercel-domain>`.
3. Under **Authorized redirect URIs**, add:
   ```text
   https://<your-vercel-domain>/api/auth/callback/google
   ```
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in Vercel and redeploy.
5. Note: Google OAuth-only accounts do not have a local password row; password-reset emails are only sent for email/password (`credential`) accounts.

### SMTP Password Reset (e.g., Resend)

1. Rotate any previously exposed SMTP key and verify a sender domain in Resend (unverified `onboarding@resend.dev` can only send to the account owner's email).
2. Set `MEETSHIELD_EMAIL_TRANSPORT=smtp`, `MEETSHIELD_SMTP_HOST=smtp.resend.com`, `MEETSHIELD_SMTP_PORT=465`, `MEETSHIELD_SMTP_SECURE=true`, `MEETSHIELD_SMTP_USER=resend`, `MEETSHIELD_SMTP_PASS=<NEW_KEY>`, `MEETSHIELD_EMAIL_FROM=<verified-address>`.
3. **Never** set `MEETSHIELD_SMTP_ALLOW_INSECURE_TLS=true` in production.

---

## 8. Background Jobs & Scheduled Maintenance

- `server/worker.ts` (continuous polling daemon) **cannot** run inside Vercel serverless functions.
- Instead, `vercel.json` configures a daily **Vercel Cron** job (`0 3 * * *`) hitting `/api/cron/jobs` — compatible with Vercel **Hobby Free** (Hobby forbids schedules more frequent than once per day and fails deployment otherwise).
- Set `MEETSHIELD_CRON_SECRET` (or Vercel's native `CRON_SECRET`) in Vercel Production. Requests without a matching `Authorization: Bearer <secret>` header return `401`; if neither variable is set, the endpoint fails closed with `503`.
- **If you need more frequent sweeps (e.g., every 5–15 minutes):** trigger `POST https://<your-domain>/api/cron/jobs` with `Authorization: Bearer <MEETSHIELD_CRON_SECRET>` from an external free scheduler (such as GitHub Actions scheduled workflow or cron-job.org). All sweeps use idempotency buckets and bounded durations.
- **Retention deletion safety gate:** `MEETSHIELD_ENABLE_RETENTION_DELETION` defaults to `false`. Expired items are safely scanned and held without deleting artifacts until you explicitly enable it.

---

## 9. Encrypted Backups & Restore (External Host Only)

Vercel serverless functions have an ephemeral filesystem. `backup.orchestrate` jobs automatically **skip** when running in serverless mode (`isServerlessRuntime() === true`) so backups are never written to temporary disk.

Run encrypted backups from a trusted local machine or private CI runner with persistent storage against your Neon **direct** connection string:

```powershell
$env:DATABASE_URL = "postgresql://neondb_owner:<OWNER_PW>@<ep-id>.<region>.aws.neon.tech/neondb?sslmode=verify-full"
$env:MEETSHIELD_BACKUP_PASSPHRASE = "<strong-passphrase-12+-chars>"
$env:MEETSHIELD_BACKUP_ROOT = "D:\meetshield-backups"
npm run backup:create
```

Restore to a fresh verification database (never blindly overwrite production):

```powershell
npm run backup:restore -- --manifest "D:\meetshield-backups\<backup-dir>\manifest.json"
```

---

## 10. First Production Deployment Sequence

1. Confirm all migrations (`0001`–`0006`) are applied on the fresh Neon database (Section 4).
2. Confirm `git status` shows only intended files and neither `.env` nor `.env.local` is staged before pushing to GitHub.
3. Push `main` to `https://github.com/RAKESH-GUNISETTI/MeetShield.git`.
4. In Vercel, **Add New → Project**, import `RAKESH-GUNISETTI/MeetShield`, select branch `main`.
5. Add all **Required** (and desired **Conditional**) environment variables from Section 6 for **Production**.
6. Deploy. Wait for `NITRO_PRESET=vercel npm run build:postgres` to complete cleanly.
7. Update `BETTER_AUTH_URL` (and Google OAuth redirect URI) if Vercel assigned a custom/production domain, then redeploy.

---

## 11. Post-Deployment Verification & Smoke Tests

1. **Health endpoint:** Open `https://<your-domain>/api/health` and verify HTTP `200` with:
   - `"ok": true`, `"backend": "postgres"`, `"database": "ok"`
   - `"authConfigured": true`
   - `"storageBackend": "postgres_bytea"`
   - `"serverlessMode": true`, `"poolMaxConnections": 1`, `"backgroundWorkerMode": "bounded_cron_sweep"`
   - `"retentionDeletionEnabled": false`
   - `"cronEndpointConfigured": true` (if cron secret set)
   - Confirm no error strings or DB URLs leak on failure.
2. **Cron auth check:** Verify unauthenticated `GET /api/cron/jobs` returns `401` (or `503` if intentionally disabled).
3. **Browser-local security headers:** Inspect response headers on `/` to confirm `Content-Security-Policy` (with per-request nonce), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`, and `Referrer-Policy`.
4. **Authentication flow:**
   - Sign up / sign in with email + password (and Google OAuth if configured).
   - Verify cookies are `HttpOnly`, `Secure`, `SameSite=Lax`.
   - Test `/forgot-password` on a `credential` account (if SMTP configured).
5. **Core workflow smoke test:**
   - Create a case on `/cases`, open `/cases/$caseId`.
   - Run browser-local media analysis on a short H.264/AAC MP4; verify Network tab shows **zero** uploads of raw video/audio bytes.
   - Verify report remains `INCONCLUSIVE`, evidence records and rule traces render, and PDF export works.
   - Verify Review Decisions, Retention & Custody, and Settings persist across full page reload.
6. **Multi-user isolation:** Sign in with a second user account in an incognito window and verify Case 1 is invisible (`404`/empty) under owner-scoped RLS.
7. **Admin role provisioning (manual SQL only):** To promote the first admin on the fresh DB, run in Neon SQL Editor:
   ```sql
   SELECT pg_catalog.set_config('app.allow_role_admin_write', 'true', true);
   UPDATE public."user" SET "role" = 'ADMIN' WHERE "email" = 'your-admin@example.com';
   ```
   (Wrap both statements inside `BEGIN; ... COMMIT;` so the transaction-local setting stays active for the `UPDATE`.)

---

## 12. Rollback & Recovery Procedure

- **Application rollback:** In Vercel → **Deployments**, click **Promote to Production** on the previous healthy deployment (instant, no rebuild).
- **Database safety:** Migrations are strictly forward-only and checksum-verified (`public.schema_migrations`). Before any future migration, create a **Neon branch** or encrypted `npm run backup:create` snapshot so you can roll back data independently.
- **Emergency incident response:** Rotate `BETTER_AUTH_SECRET` (invalidates all active sessions), rotate `MEETSHIELD_CRON_SECRET`, or rotate the `meetshield_app` password in Neon and update Vercel env vars.

---

## 13. Known Production Limitations & Manual Prerequisites

- **In-memory rate limiting:** Better Auth (`30 req/60s`) and `/api/auth` password-reset rate limits are stored in memory per serverless function instance (not shared globally across concurrent Vercel instances). Consider Vercel Firewall / WAF rules for strict global rate limiting.
- **Vercel Hobby Cron cadence:** Limited to **once per day**. Use an external scheduler if you want sub-daily maintenance sweeps.
- **Scientific boundaries:** Phase 1 reports always remain `INCONCLUSIVE`. `community-forensics-vit-int8.onnx` is an experimental uncalibrated INT8 model trained on general AI-generated imagery (low score ≠ authentic face-swap video). `aasist.onnx` covers audio spoof signals only. AV-sync and rPPG remain `UNAVAILABLE` where hardware/clock prerequisites are not met.
- **Manual human verification still required outside automation:**
  - Live spoken screen-reader audit (Windows Narrator / NVDA).
  - Real hardware testing on deployed HTTPS origin (camera, microphone, screen-share permissions across Chrome/Edge/Firefox).
  - Real production Google OAuth callback & verified-domain Resend SMTP inbox delivery.
