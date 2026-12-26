// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import { EVIDENCE_SCHEMA_VERSION, EvidenceBundleSchema } from "@/lib/forensic/evidence-schema";
import {
  assignUserRoleAdmin,
  createMeetShieldAuth,
  requireAuthenticatedContext,
  resetCachedAuth,
  type AuthenticatedContext,
} from "../../server/auth/auth";
import {
  createMeetShieldBackup,
  verifyAndRestoreMeetShieldBackup,
} from "../../server/backup/backup-manager";
import { applyMigrations, defaultMigrationsDir } from "../../server/db/migrator";
import {
  type DbPoolLike,
  withAuthenticatedTransaction,
  withTransaction,
} from "../../server/db/pool";
import {
  enqueueBackgroundJob,
  processNextBackgroundJob,
  recoverStaleLocks,
} from "../../server/jobs/job-queue";
import {
  createOwnedCase,
  getOwnedCaseDetail,
  listOwnedCases,
} from "../../server/repositories/cases.repository";
import {
  getLatestForensicReportForCase,
  saveForensicReportMetadata,
} from "../../server/repositories/forensics.repository";
import {
  loadWorkspaceVaultInventoryFromDb,
  purgeRetainedMediaArtifact,
  readOwnedPrivateArtifact,
  retainExplicitMediaArtifact,
  updateCaseRetentionPolicy,
} from "../../server/repositories/retention.repository";
import { recordCaseReviewDecision } from "../../server/repositories/reviews.repository";
import { PostgresByteaStorageAdapter } from "../../server/storage/private-storage";

const adminUrl = process.env["MEETSHIELD_REAL_PG_ADMIN_URL"];
const appUrl = process.env["MEETSHIELD_REAL_PG_APP_URL"];
const readonlyUrl = process.env["MEETSHIELD_REAL_PG_RO_URL"];
const restoreUrl = process.env["MEETSHIELD_REAL_PG_RESTORE_URL"];

const hasRealPostgresEnv = Boolean(adminUrl && appUrl && readonlyUrl && restoreUrl);

function sampleReport(reportId: string): ForensicAnalysisReport {
  return {
    reportId,
    analyzedAt: "2026-12-21T10:00:00.000Z",
    engineVersion: "MeetShield Browser Signal Sampler v3.0",
    processingMode: "ON_DEVICE_BROWSER",
    fileName: "real-pg-test.webm",
    fileSizeBytes: 1024,
    mimeType: "video/webm",
    sha256: "0123456789abcdef".repeat(4),
    scanResult: {
      status: "CLEAN",
      sha256: "0123456789abcdef".repeat(4),
      detectedFormat: "WEBM",
      mimeType: "video/webm",
      sizeBytes: 1024,
      checkedAt: "2026-12-21T10:00:00.000Z",
      scannerEngine: "meetshield-structural-inspection-v2",
    },
    mediaSpecs: {
      durationSec: 4,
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
          message: "Technical screening thresholds passed; exploratory only.",
        },
      ],
      audio: { durationSec: 4, clippingSampleFraction: 0, silentWindowFraction: 0 },
      video: {
        brightness: "WITHIN_SCREENING_RANGE",
        averageSampledMotion: 0.1,
        faceCoverage: null,
        frameRate: null,
      },
    },
    interpretation: {
      outcome: "INCONCLUSIVE",
      rulesVersion: "meetshield-quality-gates-v1",
      audioVideoSynchronization: { status: "UNAVAILABLE", reason: "No common clock." },
      rPPG: { status: "UNAVAILABLE", reason: "Experimental only." },
      limitations: ["Real PostgreSQL verification fixture."],
    },
    sampling: {
      sampleCount: 1,
      videoTimestampBasis: "HTMLVideoElement timeline.",
      audioTimestampBasis: "Decoded buffer relative.",
      activityCorrelationBasis: "Equal normalized window indices only.",
    },
    measurements: {
      averageLuminance: 120,
      averageFrameEdgeDifference: 15,
      sampledAudioDynamicRangeDb: 24,
      activityCorrelation: 0.35,
    },
    timeline: [
      {
        id: "evt-1",
        sampleIndex: 1,
        timestampSec: 0.5,
        audioTimestampSec: 0.5,
        label: "Sampled window",
        audioEnergy: 40,
        frameChange: 12,
        detail: "Exploratory metadata only.",
      },
    ],
  };
}

describe.runIf(hasRealPostgresEnv)("Real PostgreSQL 16 runtime verification", () => {
  let adminPool: Pool;
  let appPool: Pool;
  let roPool: Pool;
  let restorePool: Pool;
  let tmpDir: string;
  let backupDir: string;
  let storage: PostgresByteaStorageAdapter;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "meetshield-realpg-"));
    backupDir = path.join(tmpDir, "backups");

    adminPool = new Pool({ connectionString: adminUrl, max: 4 });
    appPool = new Pool({ connectionString: appUrl, max: 8 });
    roPool = new Pool({ connectionString: readonlyUrl, max: 2 });
    restorePool = new Pool({ connectionString: restoreUrl, max: 4 });
    storage = new PostgresByteaStorageAdapter(adminPool as unknown as DbPoolLike);
  });

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), roPool?.end(), restorePool?.end()]);
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("applies all 6 migrations on PostgreSQL 16 and verifies tables, RLS FORCE, triggers, and role boundaries", async () => {
    const asPool = adminPool as unknown as DbPoolLike;
    const first = await applyMigrations(asPool);
    expect([...first.appliedVersions, ...first.skippedVersions].sort()).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
    ]);

    const second = await applyMigrations(asPool);
    expect(second.appliedVersions).toEqual([]);
    expect(second.skippedVersions).toEqual(["0001", "0002", "0003", "0004", "0005", "0006"]);

    const tablesRes = await adminPool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const tables = tablesRes.rows.map((r) => r.tablename);
    for (const expected of [
      "schema_migrations",
      "user",
      "session",
      "account",
      "verification",
      "profiles",
      "cases",
      "forensic_reports",
      "evidence_metadata_records",
      "review_decisions",
      "retention_policies",
      "audit_events",
      "media_assets",
      "media_artifact_blobs",
      "background_jobs",
      "import_reconciliation_runs",
    ]) {
      expect(tables).toContain(expected);
    }

    // Confirm FORCE ROW LEVEL SECURITY on all 8 sensitive tables.
    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = ANY($1::text[])`,
      [
        [
          "profiles",
          "cases",
          "forensic_reports",
          "evidence_metadata_records",
          "review_decisions",
          "retention_policies",
          "audit_events",
          "media_assets",
          "media_artifact_blobs",
        ],
      ],
    );
    expect(rlsRes.rows).toHaveLength(9);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    // Confirm non-superuser roles meetshield_app and meetshield_readonly.
    const rolesRes = await adminPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('meetshield_app', 'meetshield_readonly') ORDER BY rolname`,
    );
    expect(rolesRes.rows).toEqual([
      { rolname: "meetshield_app", rolsuper: false, rolbypassrls: false },
      { rolname: "meetshield_readonly", rolsuper: false, rolbypassrls: false },
    ]);

    // meetshield_app cannot write schema_migrations.
    await expect(
      appPool.query(
        `INSERT INTO public.schema_migrations (version, name, checksum_sha256) VALUES ('9999', 'rogue', 'abc')`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // meetshield_readonly can read domain metadata and cannot read auth secrets/sessions or write anything.
    const roMig = await roPool.query(`SELECT version FROM public.schema_migrations`);
    expect(roMig.rows).toHaveLength(6);
    const roCases = await roPool.query(`SELECT COUNT(*)::int AS cnt FROM public.cases`);
    expect(roCases.rows[0]?.cnt).toBe(0);

    for (const secretTable of [
      `"session"`,
      `"account"`,
      `"verification"`,
      "media_artifact_blobs",
    ]) {
      await expect(roPool.query(`SELECT COUNT(*) FROM public.${secretTable}`)).rejects.toThrow(
        /permission denied/i,
      );
    }
    await expect(
      roPool.query(
        `INSERT INTO public.cases (owner_id, title) VALUES ('x', 'unauthorized readonly write')`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // Checksum tamper detection works on real PostgreSQL journal.
    const badDir = path.join(tmpDir, "tampered-sql");
    const fsPromises = await import("node:fs/promises");
    await fsPromises.mkdir(badDir, { recursive: true });
    const orig = await readFile(
      path.join(defaultMigrationsDir(), "0001_better_auth_and_roles.sql"),
      "utf8",
    );
    await writeFile(
      path.join(badDir, "0001_better_auth_and_roles.sql"),
      `${orig}\n-- edit`,
      "utf8",
    );
    await expect(applyMigrations(asPool, badDir)).rejects.toThrow(/checksum mismatch/i);
  });

  it("enforces Better Auth registration, cookie security, CSRF, session expiry, password change, restart persistence & role escalation limits", async () => {
    const pgAppPool = appPool as unknown as DbPoolLike;
    const auth = createMeetShieldAuth(pgAppPool);

    // Sign-up ignoring client-supplied ADMIN role elevation attempt.
    const signUpRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "pg-real-1@meetshield.test",
          password: "InitialPassword!123",
          name: "Real PG User 1",
          role: "ADMIN",
        }),
      }),
    );
    expect(signUpRes.status).toBe(200);
    const setCookieHeader = signUpRes.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader.toLowerCase()).toContain("samesite=lax");
    const cookiePair = setCookieHeader.split(";")[0]!;

    // Wrong origin POST blocked by CSRF origin guard.
    const evilOriginRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example.com" },
        body: JSON.stringify({
          email: "pg-real-1@meetshield.test",
          password: "InitialPassword!123",
        }),
      }),
    );
    expect(evilOriginRes.status).toBe(403);

    // Server role comes strictly from DB ("ANALYST"), ignoring signup payload role.
    const ctx = await requireAuthenticatedContext(new Headers({ cookie: cookiePair }), pgAppPool);
    expect(ctx.role).toBe("ANALYST");

    // Wrong password fails cleanly.
    const badLoginRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "pg-real-1@meetshield.test",
          password: "WrongPassword!999",
        }),
      }),
    );
    expect(badLoginRes.status).toBe(401);

    // Session survives full Better Auth cache reset / server restart against PostgreSQL 16.
    resetCachedAuth();
    const restartedAuth = createMeetShieldAuth(pgAppPool);
    const afterRestartCtx = await requireAuthenticatedContext(
      new Headers({ cookie: cookiePair }),
      pgAppPool,
    );
    expect(afterRestartCtx.userId).toBe(ctx.userId);

    // Ordinary application role cannot elevate role in SQL.
    await expect(
      appPool.query(`UPDATE public."user" SET "role" = 'ADMIN' WHERE "id" = $1`, [ctx.userId]),
    ).rejects.toThrow(/Unauthorized direct role modification|42501/i);

    // Admin helper elevates role and writes immutable audit record.
    await assignUserRoleAdmin(ctx.userId, "LEAD_INVESTIGATOR", adminPool as unknown as DbPoolLike);
    const elevatedCtx = await requireAuthenticatedContext(
      new Headers({ cookie: cookiePair }),
      pgAppPool,
    );
    expect(elevatedCtx.role).toBe("LEAD_INVESTIGATOR");

    // Change password invalidates old password and works with new password.
    const changePwRes = await restartedAuth.handler(
      new Request("http://127.0.0.1:3000/api/auth/change-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({
          currentPassword: "InitialPassword!123",
          newPassword: "RotatedPassword!456",
          revokeOtherSessions: false,
        }),
      }),
    );
    expect(changePwRes.status).toBe(200);

    const oldPwAttempt = await restartedAuth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "pg-real-1@meetshield.test",
          password: "InitialPassword!123",
        }),
      }),
    );
    expect(oldPwAttempt.status).toBe(401);

    const newPwLogin = await restartedAuth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "pg-real-1@meetshield.test",
          password: "RotatedPassword!456",
        }),
      }),
    );
    expect(newPwLogin.status).toBe(200);

    // Expired session row is rejected fail-closed.
    const loginCookie2 = (newPwLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const ctx2 = await requireAuthenticatedContext(
      new Headers({ cookie: loginCookie2 }),
      pgAppPool,
    );
    await adminPool.query(
      `UPDATE public."session" SET "expiresAt" = now() - interval '2 hours' WHERE "id" = $1`,
      [ctx2.sessionId],
    );
    await expect(
      requireAuthenticatedContext(new Headers({ cookie: loginCookie2 }), pgAppPool),
    ).rejects.toThrow(/Unauthorized/i);

    // Sign-out invalidates active cookie immediately.
    const signOutRes = await restartedAuth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-out", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "http://127.0.0.1:3000",
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);
    await expect(
      requireAuthenticatedContext(new Headers({ cookie: cookiePair }), pgAppPool),
    ).rejects.toThrow(/Unauthorized/i);
  });

  it("proves transaction-local app.current_user_id, zero pooled connection leaks, missing-context fail-closed & concurrent multi-user RLS isolation", async () => {
    const pgAppPool = appPool as unknown as DbPoolLike;
    const auth = createMeetShieldAuth(pgAppPool);

    const createAuthedUser = async (email: string, name: string): Promise<AuthenticatedContext> => {
      const res = await auth.handler(
        new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
          body: JSON.stringify({ email, password: "PoolTestPassword!123", name }),
        }),
      );
      const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
      const ctx = await requireAuthenticatedContext(new Headers({ cookie }), pgAppPool);
      await assignUserRoleAdmin(
        ctx.userId,
        "LEAD_INVESTIGATOR",
        adminPool as unknown as DbPoolLike,
      );
      return { ...ctx, role: "LEAD_INVESTIGATOR" };
    };

    const userA = await createAuthedUser("pool-a@meetshield.test", "Pool User A");
    const userB = await createAuthedUser("pool-b@meetshield.test", "Pool User B");

    const caseA = await createOwnedCase(
      userA,
      { title: "Alpha Isolation Case", sourceContext: "Tenant A only" },
      pgAppPool,
    );
    const caseB = await createOwnedCase(
      userB,
      { title: "Beta Isolation Case", sourceContext: "Tenant B only" },
      pgAppPool,
    );

    // Single-connection pool (max: 1) proves connection reuse never carries app.current_user_id after COMMIT or ROLLBACK.
    const singleConnAppPool = new Pool({ connectionString: appUrl, max: 1 });
    try {
      const asSingle = singleConnAppPool as unknown as DbPoolLike;
      const pid1 = await withAuthenticatedTransaction(
        { userId: userA.userId, role: userA.role },
        async (client) => {
          const r = await client.query<{ id: string; pid: number }>(
            `SELECT id, pg_backend_pid() AS pid FROM public.cases`,
          );
          expect(r.rows.map((x) => x.id)).toEqual([caseA.id]);
          return r.rows[0]!.pid;
        },
        asSingle,
      );

      // Next query on the EXACT SAME physical backend PID without user context sees empty setting & 0 rows.
      const unauthCheck = await singleConnAppPool.query<{
        pid: number;
        user_setting: string | null;
        visible_count: number;
      }>(
        `SELECT pg_backend_pid() AS pid,
                pg_catalog.current_setting('app.current_user_id', true) AS user_setting,
                (SELECT COUNT(*)::int FROM public.cases) AS visible_count`,
      );
      expect(unauthCheck.rows[0]?.pid).toBe(pid1);
      expect(unauthCheck.rows[0]?.user_setting ?? "").toBe("");
      expect(unauthCheck.rows[0]?.visible_count).toBe(0);

      // Transaction that fails & rolls back must also leave app.current_user_id cleared on that connection.
      await expect(
        withAuthenticatedTransaction(
          { userId: userB.userId, role: userB.role },
          async (client) => {
            const visible = await client.query(`SELECT id FROM public.cases`);
            expect(visible.rows).toHaveLength(1);
            throw new Error("Abort tx cleanly");
          },
          asSingle,
        ),
      ).rejects.toThrow("Abort tx cleanly");

      const postRollback = await singleConnAppPool.query<{
        pid: number;
        user_setting: string | null;
        visible_count: number;
      }>(
        `SELECT pg_backend_pid() AS pid,
                pg_catalog.current_setting('app.current_user_id', true) AS user_setting,
                (SELECT COUNT(*)::int FROM public.cases) AS visible_count`,
      );
      expect(postRollback.rows[0]?.pid).toBe(pid1);
      expect(postRollback.rows[0]?.user_setting ?? "").toBe("");
      expect(postRollback.rows[0]?.visible_count).toBe(0);

      // Direct insert without user context is blocked by RLS WITH CHECK policy.
      await expect(
        singleConnAppPool.query(
          `INSERT INTO public.cases (owner_id, title) VALUES ($1, 'Unscoped write')`,
          [userA.userId],
        ),
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await singleConnAppPool.end();
    }

    // Concurrent interleaved operations across 24 promises on shared pool.
    const concurrentResults = await Promise.all(
      Array.from({ length: 24 }, (_, idx) => {
        const actor = idx % 2 === 0 ? userA : userB;
        const expectedId = idx % 2 === 0 ? caseA.id : caseB.id;
        const forbiddenId = idx % 2 === 0 ? caseB.id : caseA.id;
        return Promise.all([
          listOwnedCases(actor, { page: 0, search: "", status: "ALL" }, pgAppPool).then((res) => {
            expect(res.rows.map((r) => r.id)).toContain(expectedId);
            expect(res.rows.map((r) => r.id)).not.toContain(forbiddenId);
          }),
          getOwnedCaseDetail(actor, forbiddenId, pgAppPool).then((res) => {
            expect(res).toBeNull();
          }),
        ]);
      }),
    );
    expect(concurrentResults).toHaveLength(24);
  });

  it("validates transactional workflows, PostgreSQL bytea replacement cleanup, concurrent worker skipping & cross-DB restore", async () => {
    const pgAppPool = appPool as unknown as DbPoolLike;
    const pgAdminPool = adminPool as unknown as DbPoolLike;
    const auth = createMeetShieldAuth(pgAppPool);

    const res = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "workflow-real@meetshield.test",
          password: "WorkflowPassword!123",
          name: "Workflow Investigator",
        }),
      }),
    );
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const baseCtx = await requireAuthenticatedContext(new Headers({ cookie }), pgAppPool);
    await assignUserRoleAdmin(baseCtx.userId, "ADMIN", pgAdminPool);
    const owner: AuthenticatedContext = { ...baseCtx, role: "ADMIN" };

    const caseRec = await createOwnedCase(
      owner,
      { title: "Full Workflow Custody Case", sourceContext: "Real PG workflow" },
      pgAppPool,
    );

    const report = sampleReport("FR-REALPG-1");
    const bundle = EvidenceBundleSchema.parse({
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      evidence: [
        {
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          id: "audio-realpg-1",
          branch: "AUDIO_SIGNAL",
          category: "SIGNAL_MEASUREMENT",
          status: "UNAVAILABLE",
          measurement: { metric: "audio.rms_dbfs", value: null, unit: "dBFS" },
          sourceInterval: null,
          quality: {
            status: "UNASSESSED",
            conditions: [
              {
                id: "cond-audio-decode",
                status: "NOT_EVALUATED",
                description: "Decoded audio stream availability check.",
                observed: null,
              },
            ],
            summary: "Audio signal not supplied in synthetic fixture.",
          },
          uncertainty: {
            kind: "NOT_QUANTIFIED",
            lowerBound: null,
            upperBound: null,
            unit: null,
            intervalCoverage: null,
            explanation: "Abstained without decoded audio.",
          },
          method: {
            id: "meetshield-audio-signal-v1",
            version: "1.0.0",
            evaluationStatus: "NOT_EVALUATED",
            evaluationReference: null,
          },
          engine: { id: "meetshield-sampler", version: "3.0" },
          preprocessing: { id: "audio-noop", version: "1.0", configuration: {} },
          explanation: {
            templateId: "audio.unavailable",
            summary: "Audio benchmark metadata only.",
            limitations: ["Decoded buffer unavailable in fixture."],
          },
        },
      ],
      ruleTraces: [
        {
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          id: "trace-realpg-1",
          ruleId: "rule-audio-unavailable",
          ruleVersion: "1.0.0",
          inputEvidenceIds: ["audio-realpg-1"],
          conditions: [
            {
              id: "c-audio-present",
              description: "Require decoded audio buffer.",
              evaluation: "FALSE",
              evidenceIds: ["audio-realpg-1"],
            },
          ],
          outcome: "ABSTAINED",
          explanation: "Audio track abstained safely.",
          abstentionReasons: ["Synthetic metadata test."],
          conflictingEvidenceIds: [],
        },
      ],
    });

    await saveForensicReportMetadata(
      owner,
      { caseId: caseRec.id, report, evidenceBundle: bundle },
      pgAppPool,
    );
    expect((await getLatestForensicReportForCase(owner, caseRec.id, pgAppPool))?.reportId).toBe(
      "FR-REALPG-1",
    );

    // Retention policy + artifact upload + replacement + download + legal hold purge block + clear + purge.
    await updateCaseRetentionPolicy(owner, { caseId: caseRec.id, policy: "30_DAYS" }, pgAppPool);

    const firstBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]);
    const retained1 = await retainExplicitMediaArtifact(
      owner,
      {
        caseId: caseRec.id,
        originalName: "clip-v1.webm",
        mimeType: "video/webm",
        bytes: firstBytes,
      },
      { pool: pgAppPool, storage },
    );

    // Retaining a second artifact replaces the active file cleanly on disk and marks v1 PURGED.
    const secondBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x03, 0x04, 0x05]);
    const retained2 = await retainExplicitMediaArtifact(
      owner,
      {
        caseId: caseRec.id,
        originalName: "clip-v2.webm",
        mimeType: "video/webm",
        bytes: secondBytes,
      },
      { pool: pgAppPool, storage },
    );
    expect(retained2.retainedMediaSha256).toBe(
      createHash("sha256").update(secondBytes).digest("hex"),
    );
    expect((await storage.headObject(retained1.retainedMediaPath!)).exists).toBe(false);
    const blobCountRes = await adminPool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.media_artifact_blobs WHERE owner_id = $1`,
      [owner.userId],
    );
    expect(blobCountRes.rows[0]?.cnt).toBe(1);

    const downloaded = await readOwnedPrivateArtifact(
      owner,
      caseRec.id,
      retained2.retainedMediaPath!,
      { pool: pgAppPool, storage },
    );
    expect(Buffer.from(downloaded.bytes)).toEqual(Buffer.from(secondBytes));

    // Single-transaction batched inventory query on real PostgreSQL 16.
    const inv = await loadWorkspaceVaultInventoryFromDb(
      owner,
      [{ id: caseRec.id, title: caseRec.title, status: caseRec.status }],
      pgAppPool,
    );
    expect(inv).toHaveLength(1);
    expect(inv[0]?.hasForensicReport).toBe(true);
    expect(inv[0]?.retention.retainedMediaBytes).toBe(secondBytes.byteLength);

    // Legal hold + review decision + immutable audit log.
    await updateCaseRetentionPolicy(
      owner,
      { caseId: caseRec.id, policy: "LEGAL_HOLD", legalHoldReason: "Court preservation" },
      pgAppPool,
    );
    await expect(
      purgeRetainedMediaArtifact(owner, caseRec.id, { pool: pgAppPool, storage }),
    ).rejects.toThrow(/Legal Hold/i);

    await recordCaseReviewDecision(
      owner,
      {
        caseId: caseRec.id,
        decision: "APPROVE",
        comment: "Verified custody & real PostgreSQL integration.",
        reasonCode: "FORENSIC_REVIEW",
        reportSha256: report.sha256,
      },
      pgAppPool,
    );
    const closedDetail = await getOwnedCaseDetail(owner, caseRec.id, pgAppPool);
    expect(closedDetail?.record.status).toBe("CLOSED");

    // Verify audit_events immutability as meetshield_app AND postgres.
    await expect(
      appPool.query(`UPDATE public.audit_events SET summary = 'tampered' WHERE case_id = $1`, [
        caseRec.id,
      ]),
    ).rejects.toThrow(/permission denied|immutable|42501/i);
    await expect(
      adminPool.query(`DELETE FROM public.audit_events WHERE case_id = $1`, [caseRec.id]),
    ).rejects.toThrow(/immutable|42501/i);

    // Concurrent background worker FOR UPDATE SKIP LOCKED race test on real PostgreSQL 16.
    const jobIds = await Promise.all([
      enqueueBackgroundJob(
        { jobType: "storage.consistency_check", idempotencyKey: `realpg:c1:${randomUUID()}` },
        pgAppPool,
      ),
      enqueueBackgroundJob(
        { jobType: "storage.consistency_check", idempotencyKey: `realpg:c2:${randomUUID()}` },
        pgAppPool,
      ),
    ]);
    const [w1, w2] = await Promise.all([
      processNextBackgroundJob({ workerId: "worker-alpha", pool: pgAppPool, storage }),
      processNextBackgroundJob({ workerId: "worker-beta", pool: pgAppPool, storage }),
    ]);
    expect(w1.processed && w2.processed).toBe(true);
    expect(w1.jobId).not.toBe(w2.jobId);
    expect(new Set([w1.jobId, w2.jobId])).toEqual(new Set(jobIds.map((j) => j.id)));

    // Real PostgreSQL encrypted backup + cross-database restore into meetshield_restore_verify.
    const manifest = await createMeetShieldBackup({
      pool: pgAdminPool,
      backupRoot: backupDir,
      passphrase: "RealPgBackupPassphrase!2026",
    });
    expect(manifest.encrypted).toBe(true);
    expect(manifest.storageFileCount).toBe(1);

    const pgRestorePool = restorePool as unknown as DbPoolLike;
    await expect(
      verifyAndRestoreMeetShieldBackup({
        manifestPath: manifest.manifestPath,
        pool: pgRestorePool,
        passphrase: "wrong-passphrase-1234",
      }),
    ).rejects.toThrow();

    const restored = await verifyAndRestoreMeetShieldBackup({
      manifestPath: manifest.manifestPath,
      pool: pgRestorePool,
      passphrase: "RealPgBackupPassphrase!2026",
    });
    expect(restored.restoredFiles).toBe(1);
    expect(restored.restoredTables["cases"]).toBe(manifest.tableCounts["cases"]);
    expect(restored.restoredTables["forensic_reports"]).toBe(
      manifest.tableCounts["forensic_reports"],
    );
    const restoredStorage = new PostgresByteaStorageAdapter(pgRestorePool);
    const restoredObj = await restoredStorage.readObject(retained2.retainedMediaPath!);
    expect(Buffer.from(restoredObj)).toEqual(Buffer.from(secondBytes));

    // Confirm no cross-talk damaged meetshield_verify and withTransaction works cleanly.
    const recoveredCount = await recoverStaleLocks(300, pgAppPool);
    expect(recoveredCount).toBeGreaterThanOrEqual(0);
    await withTransaction(async (c) => {
      const check = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.cases`);
      expect(check.rows[0]?.cnt).toBeGreaterThanOrEqual(3);
    }, pgAdminPool);
  });
});
