# MeetShield PostgreSQL Migration and Rollback Policy

## Forward-Only Migration Discipline

MeetShield uses versioned forward-only SQL migrations in `server/db/migrations/`:

1. `0001_better_auth_and_roles.sql`
2. `0002_meetshield_domain_and_rls.sql`
3. `0003_private_storage_and_jobs.sql`
4. `0004_least_privilege_grants.sql`
5. `0005_job_cancel_and_indexes.sql`
6. `0006_postgres_bytea_artifacts.sql`

Every applied file is checksummed (`SHA-256`) and recorded in `public.schema_migrations`. If a previously applied file changes in place, `server/db/migrator.ts` aborts rather than silently drifting schema.

## Rollback Policy (Expand-and-Contract + Backup Restoration)

Destructive `DROP TABLE` / `DROP COLUMN` rollbacks against a live investigative vault risk permanent custody or audit loss.

1. **Before running any migration in production:** create a verified encrypted backup via `npm run backup:create` (or `pg_dump --format=custom`) on the separate backup target (`MEETSHIELD_BACKUP_ROOT`).
2. **Application rollback first:** roll back the MeetShield Node.js container image tag using expand-and-contract compatible schemas whenever possible.
3. **Database rollback via point-in-time / verified snapshot restore:** restore the pre-migration backup into a clean PostgreSQL database using `npm run backup:restore -- --manifest <manifest.json>` and inspect `audit_events` + `media_assets` consistency before restarting traffic.
4. **Fresh disposable environment teardown only (never production data):**
   See `down_disposable_only.sql` in this directory if resetting an empty scratch database.
