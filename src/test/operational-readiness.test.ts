// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assignUserRoleAdmin,
  createMeetShieldAuth,
  listUsersAdmin,
  type AuthenticatedContext,
} from "../../server/auth/auth";
import {
  createMeetShieldBackup,
  verifyAndRestoreMeetShieldBackup,
} from "../../server/backup/backup-manager";
import { applyMigrations } from "../../server/db/migrator";
import type { DbClientLike, DbPoolLike } from "../../server/db/pool";
import {
  cancelBackgroundJob,
  enqueueBackgroundJob,
  listBackgroundJobs,
  processNextBackgroundJob,
  requeueBackgroundJob,
} from "../../server/jobs/job-queue";
import { createOwnedCase, listOwnedCases } from "../../server/repositories/cases.repository";
import { updateProfileAvatar } from "../../server/repositories/profiles.repository";
import {
  purgeRetainedMediaArtifact,
  readOwnedPrivateArtifact,
  retainExplicitMediaArtifact,
  updateCaseRetentionPolicy,
} from "../../server/repositories/retention.repository";
import {
  MAX_PG_ARTIFACT_BYTES,
  PostgresByteaStorageAdapter,
  validateStorageKey,
} from "../../server/storage/private-storage";

function createPglitePool(pg: PGlite): DbPoolLike {
  let queue: Promise<void> = Promise.resolve();
  const run = async (
    sqlText: string | { text: string; values?: unknown[] },
    params?: readonly unknown[],
  ) => {
    const text = typeof sqlText === "string" ? sqlText : sqlText.text;
    const values = typeof sqlText === "string" ? params : (sqlText.values ?? params);
    const res = await pg.query(text, values ? [...values] : undefined);
    return { rows: res.rows as never[], rowCount: res.affectedRows ?? res.rows.length };
  };
  return {
    query: run as DbPoolLike["query"],
    exec: (sql: string) => pg.exec(sql),
    async connect() {
      let release!: () => void;
      const wait = queue;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await wait;
      let done = false;
      return {
        query: run as DbClientLike["query"],
        exec: (sql: string) => pg.exec(sql),
        release() {
          if (!done) {
            done = true;
            release();
          }
        },
      };
    },
    async end() {
      await pg.close();
    },
  };
}

describe("Operational readiness: PostgreSQL bytea adapter, integrity checks, crash-safe jobs & admin controls", () => {
  let pg: PGlite;
  let pool: DbPoolLike;
  let tmpDir: string;
  let adminCtx: AuthenticatedContext;
  let analystCtx: AuthenticatedContext;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "meetshield-ops-"));
    pg = new PGlite();
    pool = createPglitePool(pg);
    const mig = await applyMigrations(pool);
    expect(mig.appliedVersions).toContain("0006");

    const auth = createMeetShieldAuth(pool);
    const adminSignup = await auth.api.signUpEmail({
      body: { name: "Admin Op", email: "admin.ops@meetshield.test", password: "StrongPassword!1" },
    });
    const analystSignup = await auth.api.signUpEmail({
      body: {
        name: "Analyst Op",
        email: "analyst.ops@meetshield.test",
        password: "StrongPassword!1",
      },
    });
    await assignUserRoleAdmin(adminSignup.user.id, "ADMIN", pool, {
      actorId: "bootstrap",
      actorName: "Bootstrap Admin",
    });
    adminCtx = {
      userId: adminSignup.user.id,
      email: adminSignup.user.email,
      role: "ADMIN",
      displayName: "Admin Op",
      image: null,
      sessionId: "s-admin",
    };
    analystCtx = {
      userId: analystSignup.user.id,
      email: analystSignup.user.email,
      role: "ANALYST",
      displayName: "Analyst Op",
      image: null,
      sessionId: "s-analyst",
    };
  }, 45_000);

  afterAll(async () => {
    await pool.end();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces PostgreSQL bytea key validation, size bounds & SHA-256 verification", async () => {
    const storage = new PostgresByteaStorageAdapter(pool);
    const caseRec = await createOwnedCase(
      adminCtx,
      { title: "Bytea Bounds Case", sourceContext: "ops" },
      pool,
    );
    await updateCaseRetentionPolicy(adminCtx, { caseId: caseRec.id, policy: "30_DAYS" }, pool);

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const state = await retainExplicitMediaArtifact(
      adminCtx,
      {
        caseId: caseRec.id,
        originalName: "../../escape test.webm",
        mimeType: "video/webm",
        bytes: payload,
      },
      { pool, storage },
    );
    expect(state.retainedMediaSha256).toBe(expectedSha);
    expect(state.retainedMediaPath?.startsWith(`${adminCtx.userId}/${caseRec.id}/`)).toBe(true);
    expect(await storage.readObject(state.retainedMediaPath!)).toEqual(payload);
    expect(await storage.headObject(state.retainedMediaPath!)).toEqual({
      exists: true,
      sizeBytes: 6,
      sha256: expectedSha,
    });
    expect(() => validateStorageKey(`../${caseRec.id}/x`)).toThrow(/path-traversal|Invalid/i);
    await expect(
      storage.putObject({
        userId: adminCtx.userId,
        caseId: caseRec.id,
        originalName: "oversized.bin",
        bytes: new Uint8Array(MAX_PG_ARTIFACT_BYTES + 1),
      }),
    ).rejects.toThrow(/exceeds PostgreSQL private storage limit/i);
  });

  it("verifies artifact SHA-256 on read, detects mismatches, and keeps failed purge in PENDING_PURGE until retry", async () => {
    const storage = new PostgresByteaStorageAdapter(pool);
    const caseRec = await createOwnedCase(
      adminCtx,
      { title: "Tamper & Recovery Case", sourceContext: "test" },
      pool,
    );
    await updateCaseRetentionPolicy(adminCtx, { caseId: caseRec.id, policy: "30_DAYS" }, pool);

    const original = new Uint8Array(Buffer.from("authentic-private-evidence-bytes"));
    const state = await retainExplicitMediaArtifact(
      adminCtx,
      {
        caseId: caseRec.id,
        originalName: "clip.webm",
        mimeType: "video/webm",
        bytes: original,
      },
      { pool, storage },
    );
    const key = state.retainedMediaPath!;

    const readOk = await readOwnedPrivateArtifact(adminCtx, caseRec.id, key, { pool, storage });
    expect(readOk.bytes).toEqual(original);
    expect(readOk.sha256).toBe(state.retainedMediaSha256);

    // Tamper stored digest -> SHA-256 read guard AND consistency check must detect mismatch.
    await pool.query(`UPDATE public.media_assets SET sha256 = $2 WHERE storage_key = $1`, [
      key,
      "f".repeat(64),
    ]);
    await expect(
      readOwnedPrivateArtifact(adminCtx, caseRec.id, key, { pool, storage }),
    ).rejects.toThrow(/SHA-256 mismatch/i);

    const auditJob = await enqueueBackgroundJob(
      { jobType: "storage.consistency_check", idempotencyKey: `ops-audit-${randomUUID()}` },
      pool,
    );
    await processNextBackgroundJob({ pool, storage });
    const jobRow = await pool.query<{
      status: string;
      result: { shaMismatches: string[]; checked: number };
    }>(`SELECT status, result FROM public.background_jobs WHERE id = $1`, [auditJob.id]);
    expect(jobRow.rows[0]?.status).toBe("SUCCEEDED");
    expect(jobRow.rows[0]?.result.shaMismatches).toContain(key);

    // Restore digest & simulate expired retention purge where delete fails first -> PENDING_PURGE -> retry SUCCEEDS.
    await pool.query(`UPDATE public.media_assets SET sha256 = $2 WHERE storage_key = $1`, [
      key,
      state.retainedMediaSha256,
    ]);
    await pool.query(
      `UPDATE public.retention_policies SET expires_at = now() - interval '1 hour' WHERE case_id = $1`,
      [caseRec.id],
    );
    const purgeJob = await enqueueBackgroundJob(
      {
        jobType: "retention.purge_artifact",
        idempotencyKey: `ops-purge-${randomUUID()}`,
        payload: { caseId: caseRec.id },
      },
      pool,
    );
    await processNextBackgroundJob({
      pool,
      storage,
      allowRetentionDeletion: true,
      simulateStorageDeleteError: () => {
        throw new Error("Simulated transient storage outage");
      },
    });
    const pendingAsset = await pool.query<{ retention_state: string }>(
      `SELECT retention_state FROM public.media_assets WHERE storage_key = $1`,
      [key],
    );
    expect(pendingAsset.rows[0]?.retention_state).toBe("PENDING_PURGE");
    await pool.query(
      `UPDATE public.background_jobs SET run_after = now() - interval '1 second' WHERE id = $1`,
      [purgeJob.id],
    );
    const retryRes = await processNextBackgroundJob({
      pool,
      storage,
      allowRetentionDeletion: true,
    });
    expect(retryRes.finalStatus).toBe("SUCCEEDED");
    const purgedAsset = await pool.query<{ retention_state: string }>(
      `SELECT retention_state FROM public.media_assets WHERE storage_key = $1`,
      [key],
    );
    expect(purgedAsset.rows[0]?.retention_state).toBe("PURGED");

    await purgeRetainedMediaArtifact(adminCtx, caseRec.id, { pool, storage });
  });

  it("supports job cancel, requeue, summary counts, and encrypted backup/restore of bytea blobs", async () => {
    const backupRoot = path.join(tmpDir, "ops-backups");
    process.env["MEETSHIELD_BACKUP_ROOT"] = backupRoot;
    delete process.env["MEETSHIELD_BACKUP_PASSPHRASE"];

    const cancelable = await enqueueBackgroundJob(
      { jobType: "backup.orchestrate", idempotencyKey: `cancel-me-${randomUUID()}` },
      pool,
    );
    expect(await cancelBackgroundJob(cancelable.id, { pool })).toBe(true);
    expect(await cancelBackgroundJob(cancelable.id, { pool })).toBe(false);

    expect(await requeueBackgroundJob(cancelable.id, { pool })).toBe(true);
    const skippedRun = await processNextBackgroundJob({ pool });
    expect(skippedRun.finalStatus).toBe("SKIPPED");

    const summary = await listBackgroundJobs({ pool });
    expect(summary.storageBackend).toBe("postgres_bytea");
    expect(summary.counts.SKIPPED).toBeGreaterThanOrEqual(1);
    expect(summary.counts.SUCCEEDED).toBeGreaterThanOrEqual(1);

    process.env["MEETSHIELD_BACKUP_PASSPHRASE"] = "StrongOpsBackupPass!2026";
    const manifest = await createMeetShieldBackup({
      pool,
      backupRoot,
      passphrase: "StrongOpsBackupPass!2026",
    });
    expect(manifest.encrypted).toBe(true);
    expect(manifest.storageFileCount).toBeGreaterThanOrEqual(1);

    const restorePg = new PGlite();
    const restorePool = createPglitePool(restorePg);
    const restored = await verifyAndRestoreMeetShieldBackup({
      manifestPath: manifest.manifestPath,
      pool: restorePool,
      passphrase: "StrongOpsBackupPass!2026",
    });
    expect(restored.restoredFiles).toBe(manifest.storageFileCount);
    await restorePool.end();
    delete process.env["MEETSHIELD_BACKUP_PASSPHRASE"];
    delete process.env["MEETSHIELD_BACKUP_ROOT"];
  });

  it("supports case ID/MS-ref search, rejects unsafe avatar URLs, and lists users safely for admins", async () => {
    const created = await createOwnedCase(
      analystCtx,
      { title: "Unique Investigation Alpha", sourceContext: "search-check" },
      pool,
    );
    const refPrefix = `MS-${created.id.slice(0, 8).toUpperCase()}`;
    const byRef = await listOwnedCases(
      analystCtx,
      { page: 0, search: refPrefix, status: "ALL" },
      pool,
    );
    expect(byRef.rows.map((r) => r.id)).toContain(created.id);

    const adminSees = await listOwnedCases(
      adminCtx,
      { page: 0, search: refPrefix, status: "ALL" },
      pool,
    );
    expect(adminSees.rows).toHaveLength(0);

    await expect(updateProfileAvatar(analystCtx, "javascript:alert(1)", pool)).rejects.toThrow(
      /PNG, JPEG, or WebP/i,
    );
    const validAvatar = "data:image/png;base64,iVBORw0KGgo=";
    const updated = await updateProfileAvatar(analystCtx, validAvatar, pool);
    expect(updated.avatar_path).toBe(validAvatar);

    const users = await listUsersAdmin(pool);
    expect(users.length).toBeGreaterThanOrEqual(2);
    expect("password" in (users[0] as unknown as Record<string, unknown>)).toBe(false);
    const roleAudit = await pool.query<{ actor_id: string }>(
      `SELECT actor_id FROM public.audit_events WHERE event_type = 'user.role_assigned' AND owner_id = $1`,
      [adminCtx.userId],
    );
    expect(roleAudit.rows[0]?.actor_id).toBe("bootstrap");
  });
});
