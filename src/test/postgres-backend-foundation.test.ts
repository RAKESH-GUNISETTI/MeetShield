// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import {
  assignUserRoleAdmin,
  createMeetShieldAuth,
  requireAuthenticatedContext,
  type AuthenticatedContext,
} from "../../server/auth/auth";
import {
  createMeetShieldBackup,
  verifyAndRestoreMeetShieldBackup,
} from "../../server/backup/backup-manager";
import { applyMigrations, defaultMigrationsDir } from "../../server/db/migrator";
import type { DbClientLike, DbPoolLike } from "../../server/db/pool";
import {
  enqueueBackgroundJob,
  processNextBackgroundJob,
  recoverStaleLocks,
} from "../../server/jobs/job-queue";
import {
  createOwnedCase,
  getOwnedCaseDetail,
  listOwnedCases,
  updateOwnedCaseDetails,
} from "../../server/repositories/cases.repository";
import {
  getLatestForensicReportForCase,
  saveForensicReportMetadata,
} from "../../server/repositories/forensics.repository";
import {
  purgeRetainedMediaArtifact,
  retainExplicitMediaArtifact,
  updateCaseRetentionPolicy,
} from "../../server/repositories/retention.repository";
import { recordCaseReviewDecision } from "../../server/repositories/reviews.repository";
import {
  PostgresByteaStorageAdapter,
  validateStorageKey,
} from "../../server/storage/private-storage";

function createPglitePoolAdapter(pg: PGlite): DbPoolLike {
  let queue: Promise<void> = Promise.resolve();

  const runQuery = async (
    sqlText: string | { text: string; values?: unknown[] },
    params?: readonly unknown[],
  ) => {
    const text = typeof sqlText === "string" ? sqlText : sqlText.text;
    const values = typeof sqlText === "string" ? params : (sqlText.values ?? params);
    const res = await pg.query(text, values ? [...values] : undefined);
    return {
      rows: res.rows as never[],
      rowCount: res.affectedRows ?? res.rows.length,
    };
  };

  return {
    query: runQuery as DbPoolLike["query"],
    exec: (sqlText: string) => pg.exec(sqlText),
    async connect() {
      let releasePrev!: () => void;
      const waitTurn = queue;
      queue = new Promise<void>((resolve) => {
        releasePrev = resolve;
      });
      await waitTurn;
      let released = false;
      const client: DbClientLike & { release(): void } = {
        query: runQuery as DbClientLike["query"],
        exec: (sqlText: string) => pg.exec(sqlText),
        release() {
          if (!released) {
            released = true;
            releasePrev();
          }
        },
      };
      return client;
    },
    async end() {
      await pg.close();
    },
  };
}

function buildValidReport(reportId: string): ForensicAnalysisReport {
  return {
    reportId,
    analyzedAt: "2026-12-20T12:00:00.000Z",
    engineVersion: "MeetShield Browser Signal Sampler v3.0",
    processingMode: "ON_DEVICE_BROWSER",
    fileName: "briefing-sample.webm",
    fileSizeBytes: 2048,
    mimeType: "video/webm",
    sha256: "abcdef1234567890".repeat(4),
    scanResult: {
      status: "CLEAN",
      sha256: "abcdef1234567890".repeat(4),
      detectedFormat: "WEBM",
      mimeType: "video/webm",
      sizeBytes: 2048,
      checkedAt: "2026-12-20T12:00:00.000Z",
      scannerEngine: "meetshield-structural-inspection-v2",
    },
    mediaSpecs: {
      durationSec: 6,
      width: 640,
      height: 360,
      hasAudio: true,
      hasVideo: true,
      frameRate: null,
    },
    quality: {
      status: "BASIC_CHECKS_PASSED",
      rulesVersion: "meetshield-quality-gates-v1",
      findings: [
        {
          code: "BASIC_TECHNICAL_CHECKS_PASSED",
          severity: "INFO",
          message: "Basic screening thresholds passed; not forensic validation.",
        },
      ],
      audio: {
        durationSec: 6,
        clippingSampleFraction: 0,
        silentWindowFraction: 0,
      },
      video: {
        brightness: "WITHIN_SCREENING_RANGE",
        averageSampledMotion: 0.12,
        faceCoverage: null,
        frameRate: null,
      },
    },
    interpretation: {
      outcome: "INCONCLUSIVE",
      rulesVersion: "meetshield-quality-gates-v1",
      audioVideoSynchronization: {
        status: "UNAVAILABLE",
        reason: "No verified common source clock.",
      },
      rPPG: {
        status: "UNAVAILABLE",
        reason: "Experimental / unvalidated physiology signal.",
      },
      limitations: ["Synthetic test metadata only."],
    },
    sampling: {
      sampleCount: 1,
      videoTimestampBasis: "HTMLVideoElement media timeline.",
      audioTimestampBasis: "Bucketed from zero.",
      activityCorrelationBasis: "Equal normalized window indices only.",
    },
    measurements: {
      averageLuminance: 128,
      averageFrameEdgeDifference: 18.5,
      sampledAudioDynamicRangeDb: 28,
      activityCorrelation: 0.4,
    },
    timeline: [
      {
        id: "evt-1",
        sampleIndex: 1,
        timestampSec: 0.5,
        audioTimestampSec: 0.5,
        label: "Sampled audio and frame activity",
        audioEnergy: 48,
        frameChange: 22,
        detail: "Exploratory values only.",
      },
    ],
  };
}

describe("MeetShield independent PostgreSQL, Better Auth, storage, jobs & backup", () => {
  let pg: PGlite;
  let pool: DbPoolLike;
  let tmpDir: string;
  let backupDir: string;
  let storage: PostgresByteaStorageAdapter;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "meetshield-pg-test-"));
    backupDir = path.join(tmpDir, "backups");
    pg = new PGlite();
    pool = createPglitePoolAdapter(pg);
    storage = new PostgresByteaStorageAdapter(pool);
  });

  afterAll(async () => {
    await pg?.close().catch(() => undefined);
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("applies versioned migrations idempotently and detects tampered SQL checksums", async () => {
    const first = await applyMigrations(pool);
    expect(first.appliedVersions).toEqual(["0001", "0002", "0003", "0004", "0005", "0006"]);
    expect(first.skippedVersions).toEqual([]);

    const second = await applyMigrations(pool);
    expect(second.appliedVersions).toEqual([]);
    expect(second.skippedVersions).toEqual(["0001", "0002", "0003", "0004", "0005", "0006"]);

    const customDir = path.join(tmpDir, "tampered-migrations");
    await rm(customDir, { recursive: true, force: true }).catch(() => undefined);
    await writeFile(path.join(tmpDir, "noop"), "ok", "utf8");
    const srcSql = await readFile(
      path.join(defaultMigrationsDir(), "0001_better_auth_and_roles.sql"),
      "utf8",
    );
    const fsPromises = await import("node:fs/promises");
    await fsPromises.mkdir(customDir, { recursive: true });
    await writeFile(
      path.join(customDir, "0001_better_auth_and_roles.sql"),
      `${srcSql}\n-- altered comment`,
      "utf8",
    );
    await expect(applyMigrations(pool, customDir)).rejects.toThrow(/checksum mismatch/i);
  });

  it("enforces Better Auth sign-up, password hashing, cookie session validation, sign-out, and role protection", async () => {
    const auth = createMeetShieldAuth(pool);

    const signUpRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "analyst1@meetshield.test",
          password: "StrongPassword!123",
          name: "Analyst One",
        }),
      }),
    );
    expect(signUpRes.status).toBe(200);
    const setCookie = signUpRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();

    const cookiePair = setCookie!.split(";")[0]!;
    const ctx = await requireAuthenticatedContext(new Headers({ cookie: cookiePair }), pool);
    expect(ctx.email).toBe("analyst1@meetshield.test");
    expect(ctx.role).toBe("ANALYST");

    // Passwords are stored salted/hashed inside public.account, never plaintext.
    const accountRes = await pool.query<{ password: string | null }>(
      `SELECT password FROM public."account" WHERE "userId" = $1`,
      [ctx.userId],
    );
    expect(accountRes.rows[0]?.password).toBeTruthy();
    expect(accountRes.rows[0]?.password).not.toContain("StrongPassword!123");

    // Direct SQL role escalation is rejected by PostgreSQL trigger.
    await expect(
      pool.query(`UPDATE public."user" SET role = 'ADMIN' WHERE id = $1`, [ctx.userId]),
    ).rejects.toThrow(/Unauthorized direct role modification|42501/i);

    // Explicit administrative role assignment succeeds and logs audit event.
    await assignUserRoleAdmin(ctx.userId, "LEAD_INVESTIGATOR", pool);
    const updatedCtx = await requireAuthenticatedContext(new Headers({ cookie: cookiePair }), pool);
    expect(updatedCtx.role).toBe("LEAD_INVESTIGATOR");

    // Sign-out invalidates the session immediately.
    const signOutRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-out", {
        method: "POST",
        headers: { cookie: cookiePair, origin: "http://127.0.0.1:3000" },
      }),
    );
    expect(signOutRes.status).toBe(200);
    await expect(
      requireAuthenticatedContext(new Headers({ cookie: cookiePair }), pool),
    ).rejects.toThrow(/Unauthorized/i);
  });

  it("isolates cross-user cases, blocks direct status/audit mutation, and persists INCONCLUSIVE metadata", async () => {
    const auth = createMeetShieldAuth(pool);
    const signUpUser = async (email: string, name: string): Promise<AuthenticatedContext> => {
      const res = await auth.handler(
        new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
          body: JSON.stringify({ email, password: "StrongPassword!123", name }),
        }),
      );
      const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
      return requireAuthenticatedContext(new Headers({ cookie }), pool);
    };

    const userA = await signUpUser("owner-a@meetshield.test", "Owner Alpha");
    await assignUserRoleAdmin(userA.userId, "LEAD_INVESTIGATOR", pool);
    const authedA: AuthenticatedContext = { ...userA, role: "LEAD_INVESTIGATOR" };

    const userB = await signUpUser("owner-b@meetshield.test", "Owner Beta");

    const caseA = await createOwnedCase(
      authedA,
      { title: "Executive Wire Verification", sourceContext: "Board room recording" },
      pool,
    );
    expect(caseA.status).toBe("OPEN");

    // Cross-user isolation: User B cannot read or mutate User A's case.
    expect(await getOwnedCaseDetail(userB, caseA.id, pool)).toBeNull();
    expect((await listOwnedCases(userB, { page: 0, search: "", status: "ALL" }, pool)).count).toBe(
      0,
    );
    await expect(
      updateOwnedCaseDetails(userB, caseA.id, { title: "Hijacked" }, pool),
    ).rejects.toThrow(/access denied|not found/i);

    // Direct SQL mutation on case status and audit events fails closed.
    await expect(
      pool.query(`UPDATE public.cases SET status = 'CLOSED' WHERE id = $1`, [caseA.id]),
    ).rejects.toThrow(/workflow|42501/i);
    await expect(
      pool.query(`DELETE FROM public.audit_events WHERE case_id = $1`, [caseA.id]),
    ).rejects.toThrow(/immutable|append-only|42501/i);

    // Verify PostgreSQL Row-Level Security blocks direct SQL cross-user reads under non-superuser role.
    await pg.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meetshield_app') THEN
          CREATE ROLE meetshield_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO meetshield_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO meetshield_app;
      REVOKE UPDATE, DELETE ON public.audit_events FROM meetshield_app;
    `);
    const rlsClient = await pool.connect();
    try {
      await rlsClient.query("BEGIN");
      await rlsClient.query("SET LOCAL ROLE meetshield_app");
      await rlsClient.query(`SELECT pg_catalog.set_config('app.current_user_id', $1, true)`, [
        userB.userId,
      ]);
      const rlsRead = await rlsClient.query(`SELECT id FROM public.cases WHERE id = $1`, [
        caseA.id,
      ]);
      expect(rlsRead.rows).toHaveLength(0);
      await rlsClient.query("COMMIT");
    } finally {
      rlsClient.release();
    }

    // Save forensic report metadata (strictly INCONCLUSIVE).
    const report = buildValidReport("FR-PG-0001");
    const saved = await saveForensicReportMetadata(authedA, { caseId: caseA.id, report }, pool);
    expect(saved.outcome).toBe("INCONCLUSIVE");
    expect((await getLatestForensicReportForCase(authedA, caseA.id, pool))?.reportId).toBe(
      "FR-PG-0001",
    );

    // Tampered non-INCONCLUSIVE verdict is rejected before DB write.
    const invalidReport = {
      ...report,
      interpretation: { ...report.interpretation, outcome: "AUTHENTIC" },
    };
    await expect(
      saveForensicReportMetadata(authedA, { caseId: caseA.id, report: invalidReport }, pool),
    ).rejects.toThrow(/Invalid forensic report/i);

    // Reviewer decision transitions case status transactionally.
    const decisions = await recordCaseReviewDecision(
      authedA,
      {
        caseId: caseA.id,
        decision: "APPROVE",
        comment: "Technical screening reviewed and cleared for closure.",
        reasonCode: "FORENSIC_REVIEW",
        reportSha256: report.sha256,
      },
      pool,
    );
    expect(decisions[0]?.nextStatus).toBe("CLOSED");
    const detailAfter = await getOwnedCaseDetail(authedA, caseA.id, pool);
    expect(detailAfter?.record.status).toBe("CLOSED");
  });

  it("enforces storage traversal protection, atomic DB rollback, and Legal Hold purge guard", async () => {
    expect(() => validateStorageKey("../etc/passwd")).toThrow();
    expect(() => validateStorageKey("user\\case\\file.webm")).toThrow();

    const userId = randomUUID();
    await pool.query(
      `INSERT INTO public."user" (id, name, email, role) VALUES ($1, 'Vault Owner', 'vault-owner@meetshield.test', 'ADMIN')`,
      [userId],
    );
    const owner: AuthenticatedContext = {
      userId,
      email: "vault-owner@meetshield.test",
      role: "ADMIN",
      displayName: "Vault Owner",
      image: null,
      sessionId: randomUUID(),
    };
    const caseRec = await createOwnedCase(
      owner,
      { title: "Retention Custody Case", sourceContext: "Private vault test" },
      pool,
    );

    // ZERO_RETENTION blocks retaining media bytes before writing to disk.
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x99, 0x88, 0x77]);
    await expect(
      retainExplicitMediaArtifact(
        owner,
        {
          caseId: caseRec.id,
          originalName: "evidence.webm",
          mimeType: "video/webm",
          bytes,
        },
        { pool, storage },
      ),
    ).rejects.toThrow(/Zero-Retention/i);

    await updateCaseRetentionPolicy(owner, { caseId: caseRec.id, policy: "30_DAYS" }, pool);

    // Simulated DB write failure rolls back file on disk so no orphan artifact lingers.
    await expect(
      retainExplicitMediaArtifact(
        owner,
        {
          caseId: caseRec.id,
          originalName: "orphan-check.webm",
          mimeType: "video/webm",
          bytes,
        },
        { pool, storage, simulateDbFailureAfterWrite: true },
      ),
    ).rejects.toThrow(/Simulated DB failure/i);

    const afterRollback = await pool.query(
      `SELECT storage_key FROM public.media_artifact_blobs WHERE owner_id = $1`,
      [userId],
    );
    expect(afterRollback.rows).toEqual([]);

    // Valid retention stores file and matches SHA-256.
    const retained = await retainExplicitMediaArtifact(
      owner,
      {
        caseId: caseRec.id,
        originalName: "retained-clip.webm",
        mimeType: "video/webm",
        bytes,
      },
      { pool, storage },
    );
    expect(retained.retainedMediaPath).toBeTruthy();
    expect(retained.retainedMediaSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    const readBack = await storage.readObject(retained.retainedMediaPath!);
    expect(Buffer.from(readBack)).toEqual(Buffer.from(bytes));

    // Legal Hold prevents manual purge.
    await updateCaseRetentionPolicy(
      owner,
      { caseId: caseRec.id, policy: "LEGAL_HOLD", legalHoldReason: "Pending subpoena" },
      pool,
    );
    await expect(purgeRetainedMediaArtifact(owner, caseRec.id, { pool, storage })).rejects.toThrow(
      /Legal Hold/i,
    );

    // Clearing Legal Hold permits atomic purge from DB and private storage.
    await updateCaseRetentionPolicy(owner, { caseId: caseRec.id, policy: "30_DAYS" }, pool);
    const purged = await purgeRetainedMediaArtifact(owner, caseRec.id, { pool, storage });
    expect(purged.retainedMediaPath).toBeNull();
    expect((await storage.headObject(retained.retainedMediaPath!)).exists).toBe(false);
  });

  it("processes background jobs with idempotency, retries, dead-lettering, and safe retention gating", async () => {
    const first = await enqueueBackgroundJob(
      { jobType: "storage.consistency_check", idempotencyKey: "consistency:test-1" },
      pool,
    );
    const dup = await enqueueBackgroundJob(
      { jobType: "storage.consistency_check", idempotencyKey: "consistency:test-1" },
      pool,
    );
    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);
    expect(dup.id).toBe(first.id);

    // Process the deduplicated consistency job before testing retry exhaustion.
    const firstRun = await processNextBackgroundJob({ pool, storage });
    expect(firstRun.jobId).toBe(first.id);
    expect(firstRun.finalStatus).toBe("SUCCEEDED");

    // Retry and DEAD_LETTER on persistent failures.
    const failing = await enqueueBackgroundJob(
      { jobType: "backup.orchestrate", idempotencyKey: "fail:test-1", maxAttempts: 2 },
      pool,
    );
    const attempt1 = await processNextBackgroundJob({
      pool,
      storage,
      simulateHandlerError: (job) => {
        if (job.id === failing.id) throw new Error("Simulated transient error");
      },
    });
    expect(attempt1.finalStatus).toBe("FAILED");
    // Force run_after back to now() so attempt 2 can run immediately in test.
    await pool.query(
      `UPDATE public.background_jobs SET run_after = now() - interval '1 second' WHERE id = $1`,
      [failing.id],
    );
    const attempt2 = await processNextBackgroundJob({
      pool,
      storage,
      simulateHandlerError: (job) => {
        if (job.id === failing.id) throw new Error("Simulated permanent error");
      },
    });
    expect(attempt2.finalStatus).toBe("DEAD_LETTER");
    const dead = await pool.query<{ status: string }>(
      `SELECT status FROM public.background_jobs WHERE id = $1`,
      [failing.id],
    );
    expect(dead.rows[0]?.status).toBe("DEAD_LETTER");

    // Stale lock recovery reclaims RUNNING jobs.
    await pool.query(
      `INSERT INTO public.background_jobs (id, job_type, status, locked_by, locked_at)
       VALUES ($1, 'storage.consistency_check', 'RUNNING', 'crashed-worker', now() - interval '20 minutes')`,
      [randomUUID()],
    );
    expect(await recoverStaleLocks(300, pool)).toBeGreaterThanOrEqual(1);

    // Retention deletion remains SKIPPED unless explicitly enabled.
    const ownerId = randomUUID();
    await pool.query(
      `INSERT INTO public."user" (id, name, email, role) VALUES ($1, 'Worker User', 'worker-user@meetshield.test', 'ADMIN')`,
      [ownerId],
    );
    const owner: AuthenticatedContext = {
      userId: ownerId,
      email: "worker-user@meetshield.test",
      role: "ADMIN",
      displayName: "Worker User",
      image: null,
      sessionId: randomUUID(),
    };
    const caseRec = await createOwnedCase(
      owner,
      { title: "Auto-Expiry Verification", sourceContext: "Worker purge check" },
      pool,
    );
    await updateCaseRetentionPolicy(owner, { caseId: caseRec.id, policy: "30_DAYS" }, pool);
    const retained = await retainExplicitMediaArtifact(
      owner,
      {
        caseId: caseRec.id,
        originalName: "expiring.webm",
        mimeType: "video/webm",
        bytes: new Uint8Array([1, 2, 3, 4]),
      },
      { pool, storage },
    );
    await pool.query(
      `UPDATE public.retention_policies SET expires_at = now() - interval '1 day' WHERE case_id = $1`,
      [caseRec.id],
    );

    await enqueueBackgroundJob({ jobType: "retention.expiry_scan" }, pool);
    // Drain queue with deletion disabled first.
    let safetyRes: { processed: boolean; finalStatus?: string } = { processed: false };
    for (let i = 0; i < 6; i += 1) {
      const r = await processNextBackgroundJob({ pool, storage, allowRetentionDeletion: false });
      if (!r.processed) break;
      safetyRes = r;
    }
    expect(safetyRes.processed || safetyRes.finalStatus).toBeTruthy();
    expect((await storage.headObject(retained.retainedMediaPath!)).exists).toBe(true);

    // Enable deletion and verify expiry scan queues + purges expired non-hold artifact.
    await enqueueBackgroundJob({ jobType: "retention.expiry_scan" }, pool);
    await processNextBackgroundJob({ pool, storage, allowRetentionDeletion: true });
    await processNextBackgroundJob({ pool, storage, allowRetentionDeletion: true });
    expect((await storage.headObject(retained.retainedMediaPath!)).exists).toBe(false);
  });

  it("creates encrypted backups, detects tampering, and restores into a clean database", async () => {
    const manifest = await createMeetShieldBackup({
      pool,
      backupRoot: backupDir,
      passphrase: "backup-passphrase-1234",
    });
    expect(manifest.encrypted).toBe(true);
    expect(manifest.tableCounts["cases"]).toBeGreaterThanOrEqual(1);

    // Restoring into a brand-new PGlite database verifies end-to-end recovery.
    const freshPg = new PGlite();
    const freshPool = createPglitePoolAdapter(freshPg);

    await expect(
      verifyAndRestoreMeetShieldBackup({
        manifestPath: manifest.manifestPath,
        pool: freshPool,
        passphrase: "wrong-passphrase-9999",
      }),
    ).rejects.toThrow();

    const restored = await verifyAndRestoreMeetShieldBackup({
      manifestPath: manifest.manifestPath,
      pool: freshPool,
      passphrase: "backup-passphrase-1234",
    });
    expect(restored.restoredTables["cases"]).toBe(manifest.tableCounts["cases"]);

    // Tampered archive SHA-256 fails verification before decryption.
    const tamperedPath = path.join(backupDir, "tampered-archive.msbak.enc");
    const origBytes = await readFile(manifest.archivePath);
    const mutated = Buffer.from(origBytes);
    mutated[mutated.length - 1] = mutated[mutated.length - 1]! ^ 0xff;
    await writeFile(tamperedPath, mutated);
    const badManifestPath = path.join(backupDir, "tampered.manifest.json");
    await writeFile(
      badManifestPath,
      JSON.stringify({ ...manifest, archivePath: tamperedPath }),
      "utf8",
    );
    await expect(
      verifyAndRestoreMeetShieldBackup({
        manifestPath: badManifestPath,
        pool: freshPool,
        passphrase: "backup-passphrase-1234",
      }),
    ).rejects.toThrow(/SHA-256 verification failed/i);

    await freshPg.close();
  });
});
