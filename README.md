# MeetShield Evidence Vault

Privacy-first, browser-local deepfake screening and case-evidence console backed exclusively by **PostgreSQL** and **Better Auth**.

- **Repository:** <https://github.com/RAKESH-GUNISETTI/MeetShield>
- **Production deployment guide (Vercel + Neon Free):** [DEPLOYMENT.md](DEPLOYMENT.md)
- **Product & architecture specs:** [MeetShield_PRD_v1.docx](MeetShield_PRD_v1.docx) and [MeetShield_MVP_Implementation_Blueprint_v1.docx](MeetShield_MVP_Implementation_Blueprint_v1.docx)
- **Research & dataset workflow:** [research/README.md](research/README.md)
- **Agent engineering rules:** [AGENTS.md](AGENTS.md)

## Architecture

- **Frontend / SSR:** React 19, TypeScript, Tailwind CSS v4, TanStack Start + TanStack Router, Nitro (`node-server` or `vercel`).
- **Backend database & private artifact storage:** PostgreSQL 16+ only.
  - Migrations live in `server/db/migrations/` (`0001`–`0006`).
  - Explicitly retained, bounded artifacts (up to 10 MiB) are stored in `public.media_artifact_blobs` (`BYTEA` with `FORCE RLS`, owner-scoped policies, and SHA-256 verification on write/read).
  - **Privacy invariant:** Raw meeting recordings, live camera/microphone/screen streams, decoded frames, audio buffers, and face/voice observations stay strictly inside the browser.
- **Authentication:** Better Auth backed by PostgreSQL (`email/password`, optional Google OAuth, and optional provider-independent SMTP/webhook password recovery).
- **On-device media analysis:**
  - MediaPipe Face Landmarker (local WASM + float16 model)
  - ONNX Runtime Web (`public/models/community-forensics-vit-int8.onnx`, INT8 inference-only, MIT; `public/models/aasist.onnx`, MIT)
  - Unmodified LGPL-2.1 `libav.js` (`public/libav/avbridge/`) software decode fallback for codecs like `mp4v`
  - Quality-aware `meetshield-evidence-v1` bundle, rule traces, and client-generated PDF reports.

## Local Setup (Windows)

### 1. Verified Database Environment

- **Native Windows PostgreSQL 16:** **Not installed** on this development machine (`C:\Program Files\PostgreSQL` and `psql` are absent).
- **Active local cluster:** PostgreSQL `16.16` running inside **WSL2 Ubuntu** on `127.0.0.1:5432`.
  - Keep the existing WSL2 cluster intact until any native replacement is installed, migrated, tested, and verified.
  - Start it when WSL2 has stopped idle:
    ```powershell
    wsl -d Ubuntu -e sh -lc "pg_ctlcluster 16 main start"
    ```
- **Optional future native Windows install (removes WSL2 dependency):**
  ```powershell
  winget install PostgreSQL.PostgreSQL.16
  ```
- Initialize least-privilege roles once on a fresh database using [`server/db/init/00-roles.sql`](server/db/init/00-roles.sql), substituting strong passwords.

### 2. Environment variables

Copy `.env.example` to `.env.local` (gitignored) and set:

- `DATABASE_URL` (least-privilege runtime role)
- `MEETSHIELD_MIGRATION_DATABASE_URL` or `DATABASE_ADMIN_URL` (privileged role for migrations and local E2E fixture seeding)
- Optional `PGSSLMODE` (`verify-full` / `require`) and `PGSSLROOTCERT` for TLS-enabled remote PostgreSQL
- `BETTER_AUTH_SECRET` (32+ random characters) and `BETTER_AUTH_URL` (`http://localhost:8080`)
- Optional `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (callback URI: `http://localhost:8080/api/auth/callback/google`)
- Optional SMTP password recovery (keep credentials strictly in gitignored `.env.local`):
  - `MEETSHIELD_EMAIL_TRANSPORT=smtp` (`none` default; also supports `webhook`)
  - `MEETSHIELD_SMTP_HOST`, `MEETSHIELD_SMTP_PORT` (`465` implicit TLS or `587` STARTTLS), `MEETSHIELD_SMTP_SECURE` (`true` for port `465`)
  - `MEETSHIELD_SMTP_USER`, `MEETSHIELD_SMTP_PASS`
  - `MEETSHIELD_EMAIL_FROM`, `MEETSHIELD_EMAIL_FROM_NAME`
- Optional `MEETSHIELD_CRON_SECRET` for `/api/cron/jobs`

> **Security note:** `.env` and `.env.local` are ignored and untracked in current `HEAD` (`369ff92`); only `.env.example` is tracked. Historical commits (such as `02f8c31`) still retain legacy unused Supabase placeholder keys—do not assume history has been rewritten. Keep real credentials strictly in gitignored `.env.local` and hosting environment variables.

### 3. Install, migrate, and run

```powershell
npm install
npm run db:migrate:status
npm run db:migrate
npm run dev
```

Useful operational scripts:

- `npm run build` / `npm run build:postgres` / `NITRO_PRESET=vercel npm run build:postgres`
- `npm run start:postgres`
- `npm run db:migrate:status`
- `npm run worker:start` (optional standalone job processor)
- `npm run backup:create` / `npm run backup:restore -- --manifest <path>`
- `npm run quality:all`

## Vercel Compatibility & External PostgreSQL

MeetShield builds cleanly for Vercel serverless functions without persistent local filesystems:

- Build target: `NITRO_PRESET=vercel npm run build:postgres` (generates `.vercel/output/nitro.json`).
- Connection pooling automatically switches to serverless bounds (`max: 1`, `allowExitOnIdle: true`, `globalThis` reuse) when `VERCEL=1` or `MEETSHIELD_SERVERLESS=true`.
- **Database requirement:** Connect Vercel to your **independently controlled PostgreSQL 16+ instance**, reachable over a stable network endpoint with **TLS enabled** (`PGSSLROOTCERT` supported) and suitable connection pooling (e.g., PgBouncer or a built-in pooler). Do not expose PostgreSQL publicly without TLS, strong credentials, and network access controls.
- Trigger bounded background maintenance via `GET`/`POST /api/cron/jobs` with `Authorization: Bearer <MEETSHIELD_CRON_SECRET>` (safe idempotency buckets).
- Retained artifacts live inside PostgreSQL `public.media_artifact_blobs` (no S3 or ephemeral disk required).

## Accessibility & Manual Screen-Reader Verification

Automated Playwright checks verify keyboard navigation, landmarks, heading hierarchy, accessible names, Escape/focus restoration, 320 px overflow, `prefers-reduced-motion`, and theme contrast.

**Live spoken screen-reader listening requires manual human verification** (`MANUAL VERIFICATION REQUIRED`):

- On Windows, open Narrator (`Win + Ctrl + Enter`) — `C:\Windows\System32\Narrator.exe` is built in. (NVDA is not preinstalled here.)
- Walk through:
  1. Landing page landmarks, language/theme toggles, and CTA links.
  2. `/auth` sign-up/log-in form labels, inline error announcements (`role="alert"`), and Google button.
  3. `/dashboard` and `/cases` skip link, create-case dialog focus trap/return, search/pagination.
  4. `/cases/$caseId` tabs, Evidence Review filter/pagination, Review Decision validation alerts, and PDF export dialog.
  5. `/retention` and `/settings` form controls, switches, and toast announcements.

## Scientific & Privacy Limitations

- Phase 1 forensic reports remain `INCONCLUSIVE`; MeetShield does not perform identity recognition, face embeddings, speaker matching, voiceprints, or definitive authenticity/fraud/manipulation verdicts.
- Retention deletion stays disabled by default (`MEETSHIELD_ENABLE_RETENTION_DELETION=false`).
- Email recovery stays honestly disabled (`MEETSHIELD_EMAIL_TRANSPORT=none`) until an SMTP or webhook provider is configured.

## Isolated ML Pipeline (`ml_pipeline/`)

Future face-swap fine-tuning and ground-truth audio evaluation tooling lives in [`ml_pipeline/`](ml_pipeline/README.md), strictly isolated from `package.json`, the web runtime, and read-only `public/models/`. Run its lightweight mock test suite with `python -m unittest discover -s ml_pipeline/tests -v`.

- **Dataset suitability note:** Supplied `LA.zip` is **ASVspoof 2019 Logical Access (LA)** — FLAC audio only (`16 kHz`, mono, zero video streams, zero AV-sync labels). It legitimately supports read-only `aasist.onnx` audio spoof evaluation on `LA_eval` (never `LA_train`), **not** AV-sync or lip-sync validation.
- FaceForensics++ acquisition, real AV-sync dataset acquisition, face-model fine-tuning, weight updates, and dataset-based threshold calibration remain explicitly deferred.
