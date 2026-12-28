import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import type { CaseStatusFilter } from "@/lib/meetshield-data";
import { ReviewDecisionInputSchema, RetentionUpdateSchema } from "@/lib/security";

type ServerDepsModules = {
  authMod: typeof import("../../server/auth/auth");
  profilesRepo: typeof import("../../server/repositories/profiles.repository");
  casesRepo: typeof import("../../server/repositories/cases.repository");
  forensicsRepo: typeof import("../../server/repositories/forensics.repository");
  reviewsRepo: typeof import("../../server/repositories/reviews.repository");
  retentionRepo: typeof import("../../server/repositories/retention.repository");
};

let serverDepsPromise: Promise<ServerDepsModules> | null = null;

function getServerDepsModules(): Promise<ServerDepsModules> {
  if (!serverDepsPromise) {
    serverDepsPromise = Promise.all([
      import("../../server/auth/auth"),
      import("../../server/repositories/profiles.repository"),
      import("../../server/repositories/cases.repository"),
      import("../../server/repositories/forensics.repository"),
      import("../../server/repositories/reviews.repository"),
      import("../../server/repositories/retention.repository"),
    ])
      .then(([authMod, profilesRepo, casesRepo, forensicsRepo, reviewsRepo, retentionRepo]) => ({
        authMod,
        profilesRepo,
        casesRepo,
        forensicsRepo,
        reviewsRepo,
        retentionRepo,
      }))
      .catch((err) => {
        serverDepsPromise = null;
        throw err;
      });
  }
  return serverDepsPromise;
}

async function loadServerDeps() {
  const mods = await getServerDepsModules();
  const request = getRequest();
  const headers = new Headers(request?.headers ?? undefined);
  const ctx = await mods.authMod.requireAuthenticatedContext(headers);
  return { ctx, ...mods };
}

export const pgGetSessionAndProfileServerFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { ctx, profilesRepo } = await loadServerDeps();
    const profile = await profilesRepo.ensureAndGetProfile(ctx);
    return {
      user: {
        id: ctx.userId,
        email: ctx.email,
        aud: "authenticated",
        created_at: profile.created_at,
        app_metadata: { role: ctx.role },
        user_metadata: {
          display_name: profile.display_name,
          jobTitle: profile.job_title,
          department: profile.department,
          organization: profile.organization,
          phone: profile.phone,
          bio: profile.bio,
          preferences: profile.preferences,
        },
      },
      profile: {
        id: profile.id,
        display_name: profile.display_name,
        avatar_path: profile.avatar_path,
        created_at: profile.created_at,
        updated_at: profile.updated_at,
      },
    };
  },
);

export const pgSaveProfileSettingsServerFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as Record<string, unknown>)
  .handler(async ({ data }) => {
    const { ctx, profilesRepo } = await loadServerDeps();
    const profile = await profilesRepo.saveProfileSettings(ctx, data);
    return {
      profile: {
        id: profile.id,
        display_name: profile.display_name,
        avatar_path: profile.avatar_path,
        created_at: profile.created_at,
        updated_at: profile.updated_at,
      },
      user: {
        id: ctx.userId,
        email: ctx.email,
        aud: "authenticated",
        created_at: profile.created_at,
        app_metadata: { role: ctx.role },
        user_metadata: {
          display_name: profile.display_name,
          jobTitle: profile.job_title,
          department: profile.department,
          organization: profile.organization,
          phone: profile.phone,
          bio: profile.bio,
          preferences: profile.preferences,
        },
      },
    };
  });

export const pgUpdateAvatarPathServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ avatarPath: z.string().nullable() }).parse(data))
  .handler(async ({ data }) => {
    const { ctx, profilesRepo } = await loadServerDeps();
    const profile = await profilesRepo.updateProfileAvatar(ctx, data.avatarPath);
    return {
      id: profile.id,
      display_name: profile.display_name,
      avatar_path: profile.avatar_path,
      created_at: profile.created_at,
      updated_at: profile.updated_at,
    };
  });

export const pgGetDashboardServerFn = createServerFn({ method: "GET" }).handler(async () => {
  const { ctx, casesRepo } = await loadServerDeps();
  return casesRepo.getDashboardSummary(ctx);
});

export const pgListCasesServerFn = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z
      .object({
        page: z.number().int().min(0),
        search: z.string().max(160),
        status: z.enum(["ALL", "OPEN", "ANALYZING", "PENDING_REVIEW", "CLOSED"]),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, casesRepo } = await loadServerDeps();
    return casesRepo.listOwnedCases(ctx, {
      page: data.page,
      search: data.search,
      status: data.status as CaseStatusFilter,
    });
  });

export const pgGetCaseDetailServerFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ caseId: z.string().uuid() }).parse(data))
  .handler(async ({ data }) => {
    const { ctx, casesRepo } = await loadServerDeps();
    const res = await casesRepo.getOwnedCaseDetail(ctx, data.caseId);
    if (!res) return null;
    return {
      record: res.record,
      activity: res.activity.map((a) => ({
        ...a,
        details: JSON.parse(JSON.stringify(a.details)) as Record<
          string,
          string | number | boolean | null
        >,
      })),
    };
  });

export const pgCreateCaseServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        title: z.string(),
        sourceContext: z.string(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, casesRepo } = await loadServerDeps();
    return casesRepo.createOwnedCase(ctx, data);
  });

export const pgUpdateCaseServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        title: z.string().optional(),
        source_context: z.string().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, casesRepo } = await loadServerDeps();
    return casesRepo.updateOwnedCaseDetails(ctx, data.caseId, {
      title: data.title,
      source_context: data.source_context,
    });
  });

export const pgGetCaseVaultServerFn = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        reportId: z.string().min(1).max(64).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    return retentionRepo.getCaseVaultBundleFromDb(
      ctx,
      data.caseId,
      undefined,
      data.reportId ?? null,
    );
  });

export const pgRecordReportExportServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        format: z.enum(["PDF", "JSON"]),
        reportId: z.string().max(64).optional(),
        sha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    return retentionRepo.recordReportExportAudit(ctx, data);
  });

export const pgLoadWorkspaceVaultInventoryServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        cases: z.array(
          z.object({
            id: z.string().uuid(),
            title: z.string(),
            status: z.enum(["OPEN", "ANALYZING", "PENDING_REVIEW", "CLOSED"]),
          }),
        ),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    return retentionRepo.loadWorkspaceVaultInventoryFromDb(ctx, data.cases);
  });

export const pgSaveForensicReportServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        report: z.unknown(),
        evidenceBundle: z.unknown().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, forensicsRepo } = await loadServerDeps();
    return forensicsRepo.saveForensicReportMetadata(ctx, data);
  });

export const pgUpdateRetentionPolicyServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        policy: RetentionUpdateSchema.shape.policy,
        legalHoldReason: RetentionUpdateSchema.shape.legalHoldReason,
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    return retentionRepo.updateCaseRetentionPolicy(ctx, data);
  });

export const pgRetainExplicitMediaServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        originalName: z.string().min(1).max(260),
        mimeType: z.string().min(1).max(120),
        contentBase64: z.string().min(1),
        scanStatus: z.enum(["CLEAN", "QUARANTINED", "REJECTED"]).default("CLEAN"),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    const bytes = new Uint8Array(Buffer.from(data.contentBase64, "base64"));
    return retentionRepo.retainExplicitMediaArtifact(ctx, {
      caseId: data.caseId,
      originalName: data.originalName,
      mimeType: data.mimeType,
      bytes,
      scanStatus: data.scanStatus,
    });
  });

export const pgPurgeRetainedMediaServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ caseId: z.string().uuid() }).parse(data))
  .handler(async ({ data }) => {
    const { ctx, retentionRepo } = await loadServerDeps();
    return retentionRepo.purgeRetainedMediaArtifact(ctx, data.caseId);
  });

export const pgRecordReviewDecisionServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        reportSha256: z.string().nullable().optional(),
      })
      .and(ReviewDecisionInputSchema)
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, reviewsRepo } = await loadServerDeps();
    return reviewsRepo.recordCaseReviewDecision(ctx, {
      caseId: data.caseId,
      decision: data.decision,
      comment: data.comment,
      reasonCode: data.reasonCode,
      reportSha256: data.reportSha256,
    });
  });

export const pgAuthorizeCasePermissionServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        permission: z.enum([
          "analysis:run",
          "review:flag",
          "review:decide",
          "retention:manage",
          "media:retain",
          "media:delete",
          "report:export",
          "audit:view",
        ]),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx, casesRepo } = await loadServerDeps();
    const { assertServerPermission } = await import("../../server/auth/auth");
    const role = assertServerPermission(ctx, data.permission);
    const detail = await casesRepo.getOwnedCaseDetail(ctx, data.caseId);
    if (!detail) {
      throw new Error("Case not found or access denied.");
    }
    return { authorized: true, role, caseId: detail.record.id };
  });

export const pgGetBackgroundJobsServerFn = createServerFn({ method: "GET" }).handler(async () => {
  const { ctx } = await loadServerDeps();
  const { assertServerPermission } = await import("../../server/auth/auth");
  assertServerPermission(ctx, "media:delete");
  const { listBackgroundJobs } = await import("../../server/jobs/job-queue");
  const summary = await listBackgroundJobs();
  return {
    retentionDeletionEnabled: summary.retentionDeletionEnabled,
    storageBackend: summary.storageBackend,
    counts: summary.counts,
    recentJobs: summary.recentJobs.map((j) => ({
      id: j.id,
      job_type: j.job_type,
      status: j.status,
      attempt_count: j.attempt_count,
      max_attempts: j.max_attempts,
      run_after: j.run_after,
      last_error: j.last_error,
      created_at: j.created_at ?? j.run_after,
      completed_at: j.completed_at ?? null,
    })),
  };
});

export const pgEnqueueBackgroundJobServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        jobType: z.enum([
          "storage.consistency_check",
          "retention.expiry_scan",
          "backup.orchestrate",
        ]),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx } = await loadServerDeps();
    const { assertServerPermission } = await import("../../server/auth/auth");
    assertServerPermission(ctx, "media:delete");
    const { enqueueBackgroundJob } = await import("../../server/jobs/job-queue");
    return enqueueBackgroundJob({
      jobType: data.jobType,
      idempotencyKey: `manual:${data.jobType}:${Math.floor(Date.now() / 1000)}:${ctx.userId}`,
      payload: { requestedBy: ctx.userId },
    });
  });

export const pgCancelBackgroundJobServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ jobId: z.string().uuid() }).parse(data))
  .handler(async ({ data }) => {
    const { ctx } = await loadServerDeps();
    const { assertServerPermission } = await import("../../server/auth/auth");
    assertServerPermission(ctx, "media:delete");
    const { cancelBackgroundJob } = await import("../../server/jobs/job-queue");
    const cancelled = await cancelBackgroundJob(data.jobId, {
      actorId: ctx.userId,
      actorName: ctx.displayName,
      actorRole: ctx.role,
    });
    return { cancelled };
  });

export const pgRequeueBackgroundJobServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ jobId: z.string().uuid() }).parse(data))
  .handler(async ({ data }) => {
    const { ctx } = await loadServerDeps();
    const { assertServerPermission } = await import("../../server/auth/auth");
    assertServerPermission(ctx, "media:delete");
    const { requeueBackgroundJob } = await import("../../server/jobs/job-queue");
    const requeued = await requeueBackgroundJob(data.jobId, {
      actorId: ctx.userId,
      actorName: ctx.displayName,
      actorRole: ctx.role,
    });
    return { requeued };
  });

export const pgListAdminUsersServerFn = createServerFn({ method: "GET" }).handler(async () => {
  const { ctx } = await loadServerDeps();
  if (ctx.role !== "ADMIN") {
    throw new Error("Forbidden: Admin role required to list workspace users.");
  }
  const { listUsersAdmin } = await import("../../server/auth/auth");
  return listUsersAdmin();
});

export const pgAssignUserRoleServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        userId: z.string().min(1).max(128),
        role: z.enum(["ADMIN", "LEAD_INVESTIGATOR", "REVIEWER", "ANALYST"]),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx } = await loadServerDeps();
    if (ctx.role !== "ADMIN") {
      throw new Error("Forbidden: Admin role required to assign user roles.");
    }
    if (data.userId === ctx.userId && data.role !== "ADMIN") {
      throw new Error("Administrators cannot remove their own ADMIN role from Settings.");
    }
    const { assignUserRoleAdmin, listUsersAdmin } = await import("../../server/auth/auth");
    const { getDatabasePool } = await import("../../server/db/pool");
    await assignUserRoleAdmin(data.userId, data.role, getDatabasePool(), {
      actorId: ctx.userId,
      actorName: ctx.displayName,
    });
    return listUsersAdmin();
  });

export const pgRecordChallengeMetadataServerFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        caseId: z.string().uuid(),
        challengeId: z.string().min(1).max(64),
        nonce: z.string().min(8).max(128),
        prompt: z.string().min(1).max(500),
        promptKind: z.enum(["HEAD_TURN_LEFT_RIGHT", "SPOKEN_PHRASE", "COUNT_ALOUD"]).optional(),
        createdAt: z.string(),
        expiresAt: z.string(),
        recordedAt: z.string(),
        requestedDurationSec: z.number().positive().max(120),
        recordedDurationSec: z.number().min(0).max(300),
        mediaMimeType: z.string().min(1).max(120),
        mediaBytes: z.number().int().positive(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        actionVerificationStatus: z
          .enum([
            "RESPONSE_CONSISTENT",
            "ACTION_NOT_OBSERVED",
            "INCONCLUSIVE",
            "UNSUPPORTED_ACTION",
            "NOT_PERFORMED",
          ])
          .optional(),
        actionAssessmentReason: z.string().max(1000).optional(),
        actionAssessmentMethodVersion: z.string().max(80).optional(),
        validSingleFaceSamples: z.number().int().min(0).max(1000).optional(),
        totalSamples: z.number().int().min(0).max(1000).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { ctx } = await loadServerDeps();
    const { assertServerPermission } = await import("../../server/auth/auth");
    assertServerPermission(ctx, "analysis:run");
    const { withAuthenticatedTransaction, getDatabasePool } = await import("../../server/db/pool");
    const { appendAuditEvent } = await import("../../server/repositories/audit.repository");

    const expiresMs = Date.parse(data.expiresAt);
    const recordedMs = Date.parse(data.recordedAt);
    if (!Number.isFinite(expiresMs) || !Number.isFinite(recordedMs) || recordedMs > expiresMs) {
      throw new Error("Challenge expired before capture could be recorded.");
    }

    const actionStatus = data.actionVerificationStatus ?? "NOT_PERFORMED";

    return withAuthenticatedTransaction(
      { userId: ctx.userId, role: ctx.role },
      async (client) => {
        const own = await client.query<{ id: string }>(
          `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
          [data.caseId, ctx.userId],
        );
        if (!own.rows[0]) {
          throw new Error("Case not found or access denied.");
        }
        const replayCheck = await client.query<{ id: string }>(
          `SELECT id FROM public.audit_events
           WHERE case_id = $1 AND event_type = 'challenge.captured'
             AND details->>'nonce' = $2
           LIMIT 1`,
          [data.caseId, data.nonce],
        );
        if (replayCheck.rows[0]) {
          throw new Error("Challenge nonce has already been recorded for this case.");
        }
        const event = await appendAuditEvent(client, {
          caseId: data.caseId,
          ownerId: ctx.userId,
          actorId: ctx.userId,
          actorName: ctx.displayName,
          actorRole: ctx.role,
          eventType: "challenge.captured",
          summary: `Recorded local challenge metadata ${data.challengeId} (action assessment: ${actionStatus})`,
          details: {
            challengeId: data.challengeId,
            nonce: data.nonce,
            promptKind: data.promptKind ?? null,
            requestedDurationSec: data.requestedDurationSec,
            recordedDurationSec: Number(data.recordedDurationSec.toFixed(3)),
            mediaMimeType: data.mediaMimeType,
            mediaBytes: data.mediaBytes,
            sha256: data.sha256,
            actionVerificationStatus: actionStatus,
            actionAssessmentMethodVersion: data.actionAssessmentMethodVersion ?? null,
            validSingleFaceSamples: data.validSingleFaceSamples ?? null,
            totalSamples: data.totalSamples ?? null,
            storage: "SESSION_MEMORY_ONLY",
          },
        });
        return { recorded: true, auditEventId: event.id };
      },
      getDatabasePool(),
    );
  });
