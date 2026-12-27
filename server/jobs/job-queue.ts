import { randomUUID } from "node:crypto";
import {
  getDatabasePool,
  isServerlessRuntime,
  withSystemTransaction,
  type DbPoolLike,
} from "../db/pool";
import { getPrivateStorageAdapter, type StorageAdapter } from "../storage/private-storage";
import { appendAuditEvent } from "../repositories/audit.repository";
import { createMeetShieldBackup, defaultBackupRoot } from "../backup/backup-manager";

export type BackgroundJobType =
  | "retention.expiry_scan"
  | "retention.purge_artifact"
  | "storage.consistency_check"
  | "backup.orchestrate";

export type BackgroundJobStatus =
  "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "DEAD_LETTER" | "SKIPPED" | "CANCELLED";

export interface BackgroundJobRecord {
  id: string;
  job_type: BackgroundJobType;
  idempotency_key: string | null;
  payload: Record<string, unknown>;
  status: BackgroundJobStatus;
  attempt_count: number;
  max_attempts: number;
  run_after: string;
  locked_by: string | null;
  last_error: string | null;
  result: Record<string, unknown> | null;
  created_at?: string | undefined;
  updated_at?: string | undefined;
  completed_at?: string | null | undefined;
}

export interface BackgroundJobQueueSummary {
  retentionDeletionEnabled: boolean;
  storageBackend: "postgres_bytea";
  counts: Record<BackgroundJobStatus, number>;
  recentJobs: BackgroundJobRecord[];
}

export function isRetentionDeletionEnabled(): boolean {
  return process.env["MEETSHIELD_ENABLE_RETENTION_DELETION"] === "true";
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export async function enqueueBackgroundJob(
  params: {
    jobType: BackgroundJobType;
    idempotencyKey?: string;
    payload?: Record<string, unknown>;
    maxAttempts?: number;
    runAfterIso?: string;
  },
  pool: DbPoolLike = getDatabasePool(),
): Promise<{ id: string; deduplicated: boolean }> {
  return withSystemTransaction(async (client) => {
    const id = randomUUID();
    const res = await client.query<{ id: string }>(
      `INSERT INTO public.background_jobs (
         id, job_type, idempotency_key, payload, max_attempts, run_after
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, COALESCE($6::timestamptz, now()))
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        id,
        params.jobType,
        params.idempotencyKey ?? null,
        JSON.stringify(params.payload ?? {}),
        Math.max(1, params.maxAttempts ?? 3),
        params.runAfterIso ?? null,
      ],
    );
    if (res.rows[0]) {
      return { id: res.rows[0].id, deduplicated: false };
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM public.background_jobs WHERE idempotency_key = $1`,
      [params.idempotencyKey],
    );
    return { id: existing.rows[0]!.id, deduplicated: true };
  }, pool);
}

/**
 * Reclaims jobs left in RUNNING state if a worker process terminated mid-job.
 */
export async function recoverStaleLocks(
  staleAfterSeconds = 300,
  pool: DbPoolLike = getDatabasePool(),
): Promise<number> {
  return withSystemTransaction(async (client) => {
    const res = await client.query(
      `UPDATE public.background_jobs
       SET status = 'PENDING', locked_by = NULL, locked_at = NULL,
           last_error = COALESCE(last_error, 'Recovered stale lock after worker restart')
       WHERE status = 'RUNNING'
         AND locked_at < now() - ($1::int * interval '1 second')`,
      [staleAfterSeconds],
    );
    return res.rowCount ?? 0;
  }, pool);
}

export async function cancelBackgroundJob(
  jobId: string,
  options: { pool?: DbPoolLike; actorId?: string; actorName?: string; actorRole?: string } = {},
): Promise<boolean> {
  const pool = options.pool ?? getDatabasePool();
  return withSystemTransaction(async (client) => {
    const res = await client.query<{ id: string; job_type: string }>(
      `UPDATE public.background_jobs
       SET status = 'CANCELLED', locked_by = NULL, locked_at = NULL, completed_at = now(),
           last_error = 'Cancelled by administrator.'
       WHERE id = $1 AND status IN ('PENDING', 'FAILED')
       RETURNING id, job_type`,
      [jobId],
    );
    const updated = res.rows[0];
    if (!updated) return false;
    await appendAuditEvent(client, {
      ownerId: null,
      actorId: options.actorId ?? "system-admin",
      actorName: options.actorName ?? "MeetShield Administrator",
      actorRole: options.actorRole ?? "ADMIN",
      eventType: "job.cancelled",
      summary: `Cancelled background job ${updated.job_type} (${updated.id})`,
      details: { jobId: updated.id, jobType: updated.job_type },
    });
    return true;
  }, pool);
}

export async function requeueBackgroundJob(
  jobId: string,
  options: { pool?: DbPoolLike; actorId?: string; actorName?: string; actorRole?: string } = {},
): Promise<boolean> {
  const pool = options.pool ?? getDatabasePool();
  return withSystemTransaction(async (client) => {
    const res = await client.query<{ id: string; job_type: string }>(
      `UPDATE public.background_jobs
       SET status = 'PENDING',
           attempt_count = 0,
           run_after = now(),
           locked_by = NULL,
           locked_at = NULL,
           completed_at = NULL,
           last_error = NULL
       WHERE id = $1 AND status IN ('FAILED', 'DEAD_LETTER', 'CANCELLED', 'SKIPPED')
       RETURNING id, job_type`,
      [jobId],
    );
    const updated = res.rows[0];
    if (!updated) return false;
    await appendAuditEvent(client, {
      ownerId: null,
      actorId: options.actorId ?? "system-admin",
      actorName: options.actorName ?? "MeetShield Administrator",
      actorRole: options.actorRole ?? "ADMIN",
      eventType: "job.requeued",
      summary: `Requeued background job ${updated.job_type} (${updated.id})`,
      details: { jobId: updated.id, jobType: updated.job_type },
    });
    return true;
  }, pool);
}

export async function listBackgroundJobs(
  options: { pool?: DbPoolLike; limit?: number } = {},
): Promise<BackgroundJobQueueSummary> {
  const pool = options.pool ?? getDatabasePool();
  const limit = Math.max(1, Math.min(100, options.limit ?? 30));
  const storageBackend = getPrivateStorageAdapter(pool).backendId;

  return withSystemTransaction(async (client) => {
    const countsRes = await client.query<{ status: BackgroundJobStatus; cnt: string | number }>(
      `SELECT status, COUNT(*)::int AS cnt FROM public.background_jobs GROUP BY status`,
    );
    const counts: Record<BackgroundJobStatus, number> = {
      PENDING: 0,
      RUNNING: 0,
      SUCCEEDED: 0,
      FAILED: 0,
      DEAD_LETTER: 0,
      SKIPPED: 0,
      CANCELLED: 0,
    };
    for (const row of countsRes.rows) {
      if (row.status in counts) {
        counts[row.status] = Number(row.cnt);
      }
    }

    const recentRes = await client.query<{
      id: string;
      job_type: BackgroundJobType;
      idempotency_key: string | null;
      payload: Record<string, unknown>;
      status: BackgroundJobStatus;
      attempt_count: number;
      max_attempts: number;
      run_after: Date | string;
      locked_by: string | null;
      last_error: string | null;
      result: Record<string, unknown> | null;
      created_at: Date | string;
      updated_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT id, job_type, idempotency_key, payload, status, attempt_count, max_attempts,
              run_after, locked_by, last_error, result, created_at, updated_at, completed_at
       FROM public.background_jobs
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit],
    );

    return {
      retentionDeletionEnabled: isRetentionDeletionEnabled(),
      storageBackend,
      counts,
      recentJobs: recentRes.rows.map((r) => ({
        ...r,
        run_after: toIso(r.run_after) ?? new Date(0).toISOString(),
        created_at: toIso(r.created_at) ?? undefined,
        updated_at: toIso(r.updated_at) ?? undefined,
        completed_at: toIso(r.completed_at),
      })),
    };
  }, pool);
}

async function claimNextJob(
  workerId: string,
  pool: DbPoolLike,
): Promise<BackgroundJobRecord | null> {
  return withSystemTransaction(async (client) => {
    const res = await client.query<BackgroundJobRecord>(
      `WITH candidate AS (
         SELECT id
         FROM public.background_jobs
         WHERE status IN ('PENDING', 'FAILED')
           AND run_after <= now()
           AND attempt_count < max_attempts
         ORDER BY run_after ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.background_jobs AS j
       SET status = 'RUNNING',
           locked_by = $1,
           locked_at = now(),
           attempt_count = j.attempt_count + 1
       FROM candidate
       WHERE j.id = candidate.id
       RETURNING j.id, j.job_type, j.idempotency_key, j.payload, j.status,
                 j.attempt_count, j.max_attempts, j.run_after::text, j.locked_by,
                 j.last_error, j.result`,
      [workerId],
    );
    return res.rows[0] ?? null;
  }, pool);
}

export async function processNextBackgroundJob(
  options: {
    workerId?: string;
    pool?: DbPoolLike;
    storage?: StorageAdapter;
    allowRetentionDeletion?: boolean;
    simulateHandlerError?: (job: BackgroundJobRecord) => void;
    simulateStorageDeleteError?: (storageKey: string) => void;
  } = {},
): Promise<{ processed: boolean; jobId?: string; finalStatus?: string }> {
  const pool = options.pool ?? getDatabasePool();
  const storage = options.storage ?? getPrivateStorageAdapter(pool);
  const workerId = options.workerId ?? `worker-${process.pid}`;
  const deletionEnabled = options.allowRetentionDeletion ?? isRetentionDeletionEnabled();

  const job = await claimNextJob(workerId, pool);
  if (!job) return { processed: false };

  try {
    options.simulateHandlerError?.(job);

    let resultPayload: Record<string, unknown> = {};
    let finalStatus: "SUCCEEDED" | "SKIPPED" = "SUCCEEDED";

    if (job.job_type === "retention.expiry_scan") {
      if (!deletionEnabled) {
        finalStatus = "SKIPPED";
        resultPayload = {
          skippedReason:
            "MEETSHIELD_ENABLE_RETENTION_DELETION is disabled; no expired artifacts deleted.",
        };
      } else {
        const queued: string[] = [];
        await withSystemTransaction(async (client) => {
          const expired = await client.query<{
            case_id: string;
            owner_id: string;
            policy: string;
          }>(
            `SELECT rp.case_id, rp.owner_id, rp.policy
             FROM public.retention_policies rp
             WHERE rp.policy <> 'LEGAL_HOLD'
               AND rp.expires_at IS NOT NULL
               AND rp.expires_at <= now()
               AND rp.auto_purged_at IS NULL
             ORDER BY rp.expires_at ASC
             LIMIT 50`,
          );
          for (const row of expired.rows) {
            await client.query(
              `INSERT INTO public.background_jobs (
                 id, job_type, idempotency_key, payload
               )
               VALUES ($1, 'retention.purge_artifact', $2, $3::jsonb)
               ON CONFLICT (idempotency_key) DO NOTHING`,
              [
                randomUUID(),
                `purge:${row.case_id}:${row.policy}`,
                JSON.stringify({ caseId: row.case_id, ownerId: row.owner_id }),
              ],
            );
            queued.push(row.case_id);
          }
        }, pool);
        resultPayload = { queuedCases: queued };
      }
    } else if (job.job_type === "retention.purge_artifact") {
      if (!deletionEnabled) {
        finalStatus = "SKIPPED";
        resultPayload = {
          skippedReason:
            "MEETSHIELD_ENABLE_RETENTION_DELETION is disabled; artifact purge held safely.",
        };
      } else {
        const caseId = String(job.payload["caseId"] ?? "");
        // Phase 1: Lock policy & assets, enforce Legal Hold, transition RETAINED -> PENDING_PURGE.
        const stageOutcome = await withSystemTransaction(async (client) => {
          const rp = await client.query<{ policy: string; owner_id: string }>(
            `SELECT policy, owner_id FROM public.retention_policies WHERE case_id = $1 FOR UPDATE`,
            [caseId],
          );
          if (!rp.rows[0] || rp.rows[0].policy === "LEGAL_HOLD") {
            return {
              skipped: true as const,
              reason: "Case missing or protected by LEGAL_HOLD.",
              ownerId: "",
              keys: [] as string[],
            };
          }
          const ownerId = rp.rows[0].owner_id;
          const active = await client.query<{ storage_key: string }>(
            `SELECT storage_key
             FROM public.media_assets
             WHERE case_id = $1 AND retention_state IN ('RETAINED', 'PENDING_PURGE')
             FOR UPDATE`,
            [caseId],
          );
          const keys = active.rows.map((r) => r.storage_key);

          if (keys.length > 0) {
            await client.query(
              `UPDATE public.media_assets
               SET retention_state = 'PENDING_PURGE'
               WHERE case_id = $1 AND retention_state = 'RETAINED'`,
              [caseId],
            );
          }
          return { skipped: false as const, ownerId, keys };
        }, pool);

        if (stageOutcome.skipped) {
          finalStatus = "SKIPPED";
          resultPayload = { skippedReason: stageOutcome.reason };
        } else {
          // Phase 2: Delete underlying storage objects outside the DB transaction.
          // If any delete throws, assets remain PENDING_PURGE so retry finishes cleanly.
          for (const k of stageOutcome.keys) {
            options.simulateStorageDeleteError?.(k);
            await storage.deleteObject(k);
          }

          // Phase 3: Finalize DB state and append immutable audit event once storage deletion succeeds.
          await withSystemTransaction(async (client) => {
            await client.query(
              `UPDATE public.media_assets
               SET retention_state = 'PURGED', purged_at = now()
               WHERE case_id = $1 AND retention_state = 'PENDING_PURGE'`,
              [caseId],
            );
            await client.query(
              `UPDATE public.retention_policies
               SET auto_purged_at = now()
               WHERE case_id = $1`,
              [caseId],
            );
            await appendAuditEvent(client, {
              caseId,
              ownerId: stageOutcome.ownerId,
              actorId: "retention-worker",
              actorName: "MeetShield Retention Worker",
              actorRole: "SYSTEM",
              eventType: "media.auto_expired",
              summary: `Auto-expired and purged ${stageOutcome.keys.length} retained artifact(s)`,
              details: { purgedKeysCount: stageOutcome.keys.length, jobId: job.id },
            });
          }, pool);

          resultPayload = { caseId, purgedFiles: stageOutcome.keys.length };
        }
      }
    } else if (job.job_type === "storage.consistency_check") {
      // Read snapshot in a short DB transaction so storage I/O never pins a DB connection.
      const snapshot = await withSystemTransaction(async (client) => {
        const retained = await client.query<{
          id: string;
          storage_key: string;
          size_bytes: string | number;
          sha256: string;
        }>(
          `SELECT id, storage_key, size_bytes, sha256
           FROM public.media_assets
           WHERE retention_state IN ('RETAINED', 'PENDING_PURGE')`,
        );
        const allKeysRes = await client.query<{ storage_key: string }>(
          `SELECT storage_key FROM public.media_assets`,
        );
        return {
          retained: retained.rows.map((r) => ({
            id: r.id,
            storage_key: r.storage_key,
            size_bytes: Number(r.size_bytes),
            sha256: r.sha256,
          })),
          knownDbKeys: new Set(allKeysRes.rows.map((r) => r.storage_key)),
        };
      }, pool);

      const missingOnDisk: string[] = [];
      const sizeMismatches: { storageKey: string; expectedBytes: number; actualBytes: number }[] =
        [];
      const shaMismatches: string[] = [];
      let checked = 0;

      for (const asset of snapshot.retained) {
        checked += 1;
        const head = await storage.headObject(asset.storage_key);
        if (!head.exists) {
          missingOnDisk.push(asset.storage_key);
        } else {
          if (head.sizeBytes !== null && head.sizeBytes !== asset.size_bytes) {
            sizeMismatches.push({
              storageKey: asset.storage_key,
              expectedBytes: asset.size_bytes,
              actualBytes: head.sizeBytes,
            });
          }
          if (head.sha256 && head.sha256 !== asset.sha256) {
            shaMismatches.push(asset.storage_key);
          }
        }
      }

      const orphanKeys: string[] = [];
      if (storage.listObjectKeys) {
        const storedKeys = await storage.listObjectKeys();
        for (const key of storedKeys) {
          if (!snapshot.knownDbKeys.has(key)) {
            orphanKeys.push(key);
          }
        }
      }

      await withSystemTransaction(async (client) => {
        await appendAuditEvent(client, {
          ownerId: null,
          actorId: "retention-worker",
          actorName: "MeetShield Storage Auditor",
          actorRole: "SYSTEM",
          eventType: "storage.consistency_checked",
          summary: `Checked ${checked} retained artifact(s); missing=${missingOnDisk.length}, sizeMismatches=${sizeMismatches.length}, shaMismatches=${shaMismatches.length}, orphans=${orphanKeys.length}`,
          details: {
            checked,
            missingOnDisk: missingOnDisk.slice(0, 50),
            sizeMismatches: sizeMismatches.slice(0, 50),
            shaMismatches: shaMismatches.slice(0, 50),
            orphanCount: orphanKeys.length,
            orphanSample: orphanKeys.slice(0, 20),
          },
        });
      }, pool);

      resultPayload = {
        checked,
        missingOnDisk,
        sizeMismatches,
        shaMismatches,
        orphanCount: orphanKeys.length,
        orphanSample: orphanKeys.slice(0, 20),
      };
    } else if (job.job_type === "backup.orchestrate") {
      if (isServerlessRuntime()) {
        finalStatus = "SKIPPED";
        resultPayload = {
          skippedReason:
            "Encrypted local-disk backups are disabled in serverless runtimes. Run npm run backup:create on an external persistent host.",
        };
      } else {
        const passphrase = process.env["MEETSHIELD_BACKUP_PASSPHRASE"]?.trim() ?? "";
        if (passphrase.length < 12) {
          finalStatus = "SKIPPED";
          resultPayload = {
            skippedReason:
              "MEETSHIELD_BACKUP_PASSPHRASE (12+ chars) is not configured; automated encrypted backups remain paused.",
          };
        } else {
          const manifest = await createMeetShieldBackup({
            pool,
            storage,
            backupRoot: defaultBackupRoot(),
            passphrase,
          });
          resultPayload = {
            backupId: manifest.backupId,
            encrypted: manifest.encrypted,
            archiveSha256: manifest.archiveSha256,
            tableCounts: manifest.tableCounts,
            storageFileCount: manifest.storageFileCount,
          };
        }
      }
    }

    await withSystemTransaction(async (client) => {
      await client.query(
        `UPDATE public.background_jobs
         SET status = $2, locked_by = NULL, locked_at = NULL,
             last_error = NULL, result = $3::jsonb, completed_at = now()
         WHERE id = $1`,
        [job.id, finalStatus, JSON.stringify(resultPayload)],
      );
    }, pool);

    return { processed: true, jobId: job.id, finalStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const exhausted = job.attempt_count >= job.max_attempts;
    const nextStatus = exhausted ? "DEAD_LETTER" : "FAILED";
    const backoffSeconds = Math.min(300, Math.pow(2, job.attempt_count) * 5);

    await withSystemTransaction(async (client) => {
      await client.query(
        `UPDATE public.background_jobs
         SET status = $2,
             locked_by = NULL,
             locked_at = NULL,
             last_error = $3,
             run_after = now() + ($4::int * interval '1 second')
         WHERE id = $1`,
        [job.id, nextStatus, message.slice(0, 1000), backoffSeconds],
      );
    }, pool);

    return { processed: true, jobId: job.id, finalStatus: nextStatus };
  }
}

export interface BoundedJobSweepResult {
  recoveredLocks: number;
  enqueuedScan: boolean;
  enqueuedAudit: boolean;
  processedCount: number;
  elapsedMs: number;
  stoppedReason: "QUEUE_EMPTY" | "MAX_JOBS_REACHED" | "TIME_BUDGET_EXHAUSTED";
  results: Array<{ jobId: string; finalStatus: string }>;
}

/**
 * Bounded, idempotent background-job sweep designed for serverless schedulers
 * (e.g., Vercel Cron or external HTTPS schedulers) without requiring a daemon loop.
 */
export async function runBoundedJobSweep(
  options: {
    pool?: DbPoolLike;
    storage?: StorageAdapter;
    maxJobs?: number;
    maxDurationMs?: number;
    staleLockSeconds?: number;
  } = {},
): Promise<BoundedJobSweepResult> {
  const pool = options.pool ?? getDatabasePool();
  const maxJobs = Math.max(1, Math.min(50, options.maxJobs ?? 5));
  const maxDurationMs = Math.max(500, Math.min(55_000, options.maxDurationMs ?? 8_000));
  const startedAt = Date.now();

  const recoveredLocks = await recoverStaleLocks(options.staleLockSeconds ?? 300, pool);

  // Deduplicated hourly/5-minute idempotency buckets keep repeated cron invocations safe.
  const minuteBucket = Math.floor(startedAt / 60_000);
  const fiveMinBucket = Math.floor(startedAt / 300_000);
  const scanRes = await enqueueBackgroundJob(
    {
      jobType: "retention.expiry_scan",
      idempotencyKey: `cron-expiry-scan:${minuteBucket}`,
    },
    pool,
  );
  const auditRes = await enqueueBackgroundJob(
    {
      jobType: "storage.consistency_check",
      idempotencyKey: `cron-consistency:${fiveMinBucket}`,
    },
    pool,
  );

  const results: Array<{ jobId: string; finalStatus: string }> = [];
  let stoppedReason: BoundedJobSweepResult["stoppedReason"] = "QUEUE_EMPTY";

  while (results.length < maxJobs) {
    if (Date.now() - startedAt >= maxDurationMs) {
      stoppedReason = "TIME_BUDGET_EXHAUSTED";
      break;
    }
    const step = await processNextBackgroundJob({
      pool,
      ...(options.storage ? { storage: options.storage } : {}),
    });
    if (!step.processed) {
      stoppedReason = "QUEUE_EMPTY";
      break;
    }
    results.push({
      jobId: step.jobId ?? "unknown",
      finalStatus: step.finalStatus ?? "UNKNOWN",
    });
    if (results.length >= maxJobs) {
      stoppedReason = "MAX_JOBS_REACHED";
    }
  }

  return {
    recoveredLocks,
    enqueuedScan: !scanRes.deduplicated,
    enqueuedAudit: !auditRes.deduplicated,
    processedCount: results.length,
    elapsedMs: Date.now() - startedAt,
    stoppedReason,
    results,
  };
}
