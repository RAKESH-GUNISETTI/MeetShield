import { createHash } from "node:crypto";
import { assertServerPermission, type AuthenticatedContext } from "../auth/auth";
import { getDatabasePool, withAuthenticatedTransaction, type DbPoolLike } from "../db/pool";
import {
  MAX_MEDIA_BYTES,
  RetentionUpdateSchema,
  enforceRateLimit,
  type MediaScanStatus,
  type RetentionPolicy,
} from "../../src/lib/security";
import {
  computeExpiryIso,
  type CaseRetentionState,
  type CaseVaultBundle,
  type ReviewDecisionRecord,
  type SavedEvidenceMetadataRecord,
  type SavedEvidenceSummary,
  type SavedReportHistoryItem,
  type VaultAuditAction,
  type VaultAuditEntry,
} from "../../src/lib/vault-storage";
import {
  getPrivateStorageAdapter,
  PostgresByteaStorageAdapter,
  type StorageAdapter,
} from "../storage/private-storage";
import { appendAuditEvent, listAuditEventsForCase } from "./audit.repository";
import type { UserRole } from "../../src/lib/rbac";

const DEFAULT_RETENTION_UPDATED_AT = new Date(0).toISOString();

function mapAuditAction(eventType: string): VaultAuditAction {
  const normalized = eventType.trim();
  if (!normalized) return "case.updated";
  return normalized as VaultAuditAction;
}

function parseSavedEvidenceSummary(
  rawSummary: Record<string, string | number | boolean | null> | null | undefined,
  persistedRecordCount?: number,
): SavedEvidenceSummary | null {
  if (!rawSummary || typeof rawSummary !== "object") return null;
  if (typeof rawSummary["totalRecords"] !== "number") return null;
  return {
    schemaVersion: String(rawSummary["schemaVersion"] ?? "meetshield-evidence-v1"),
    totalRecords: Number(rawSummary["totalRecords"] ?? 0),
    availableCount: Number(rawSummary["availableCount"] ?? 0),
    unavailableCount: Number(rawSummary["unavailableCount"] ?? 0),
    insufficientQualityCount: Number(rawSummary["insufficientQualityCount"] ?? 0),
    inconclusiveCount: Number(rawSummary["inconclusiveCount"] ?? 0),
    ruleTracesCount: Number(rawSummary["ruleTracesCount"] ?? 0),
    ...(persistedRecordCount !== undefined ? { persistedRecordCount } : {}),
    ...(typeof rawSummary["faceVisibleSampleFraction"] === "number" ||
    rawSummary["faceVisibleSampleFraction"] === null
      ? {
          faceVisibleSampleFraction: rawSummary["faceVisibleSampleFraction"] as number | null,
        }
      : {}),
    ...(typeof rawSummary["rppgStatus"] === "string" || rawSummary["rppgStatus"] === null
      ? { rppgStatus: rawSummary["rppgStatus"] as string | null }
      : {}),
    ...(typeof rawSummary["rppgReason"] === "string" || rawSummary["rppgReason"] === null
      ? { rppgReason: rawSummary["rppgReason"] as string | null }
      : {}),
    ...(typeof rawSummary["silentWindowFraction"] === "number" ||
    rawSummary["silentWindowFraction"] === null
      ? { silentWindowFraction: rawSummary["silentWindowFraction"] as number | null }
      : {}),
  };
}

export async function recordReportExportAudit(
  ctx: AuthenticatedContext,
  params: {
    caseId: string;
    format: "PDF" | "JSON";
    reportId?: string | undefined;
    sha256?: string | undefined;
  },
  pool: DbPoolLike = getDatabasePool(),
): Promise<{ authorized: true; role: UserRole; caseId: string; auditEventId: string }> {
  const role = assertServerPermission(ctx, "report:export");
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const own = await client.query<{ id: string }>(
        `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
        [params.caseId, ctx.userId],
      );
      if (!own.rows[0]) {
        throw new Error("Case not found or access denied.");
      }
      const event = await appendAuditEvent(client, {
        caseId: params.caseId,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "report.exported",
        summary: `Exported ${params.format} case summary${params.reportId ? ` (${params.reportId})` : ""}`,
        details: {
          format: params.format,
          reportId: params.reportId ?? null,
          sha256: params.sha256 ?? null,
        },
      });
      return { authorized: true, role, caseId: params.caseId, auditEventId: event.id };
    },
    pool,
  );
}

export async function getCaseRetentionState(
  ctx: AuthenticatedContext,
  caseId: string,
  pool: DbPoolLike = getDatabasePool(),
): Promise<CaseRetentionState> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const policyRes = await client.query<{
        policy: RetentionPolicy;
        legal_hold_reason: string;
        expires_at: Date | string | null;
        updated_at: Date | string;
        auto_purged_at: Date | string | null;
      }>(
        `SELECT policy, legal_hold_reason, expires_at, updated_at, auto_purged_at
         FROM public.retention_policies
         WHERE case_id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );

      const mediaRes = await client.query<{
        storage_key: string;
        original_name: string;
        size_bytes: string | number;
        sha256: string;
        scan_status: MediaScanStatus;
      }>(
        `SELECT storage_key, original_name, size_bytes, sha256, scan_status
         FROM public.media_assets
         WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'RETAINED'
         ORDER BY created_at DESC
         LIMIT 1`,
        [caseId, ctx.userId],
      );

      const p = policyRes.rows[0];
      const m = mediaRes.rows[0];
      return {
        policy: p?.policy ?? "ZERO_RETENTION",
        legalHoldReason: p?.legal_hold_reason ?? "",
        expiresAt:
          p?.expires_at instanceof Date
            ? p.expires_at.toISOString()
            : p?.expires_at
              ? String(p.expires_at)
              : null,
        retainedMediaPath: m?.storage_key ?? null,
        retainedMediaName: m?.original_name ?? null,
        retainedMediaBytes: m ? Number(m.size_bytes) : 0,
        retainedMediaSha256: m?.sha256 ?? null,
        scanStatus: m?.scan_status ?? "NOT_RETAINED",
        updatedAt:
          p?.updated_at instanceof Date
            ? p.updated_at.toISOString()
            : p?.updated_at
              ? String(p.updated_at)
              : DEFAULT_RETENTION_UPDATED_AT,
        autoPurgedAt:
          p?.auto_purged_at instanceof Date
            ? p.auto_purged_at.toISOString()
            : p?.auto_purged_at
              ? String(p.auto_purged_at)
              : null,
      };
    },
    pool,
  );
}

export async function updateCaseRetentionPolicy(
  ctx: AuthenticatedContext,
  params: {
    caseId: string;
    policy: RetentionPolicy;
    legalHoldReason?: string | undefined;
  },
  pool: DbPoolLike = getDatabasePool(),
): Promise<CaseRetentionState> {
  assertServerPermission(ctx, "retention:manage");
  enforceRateLimit(`pg:retention:update:${ctx.userId}`, 25, 60_000);
  const parsed = RetentionUpdateSchema.parse({
    policy: params.policy,
    legalHoldReason: params.legalHoldReason,
  });

  if (parsed.policy === "LEGAL_HOLD" && (parsed.legalHoldReason ?? "").trim().length < 4) {
    throw new Error("A Legal Hold justification (at least 4 characters) is required.");
  }

  const expiresAt = computeExpiryIso(parsed.policy);

  await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const caseCheck = await client.query<{ id: string }>(
        `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
        [params.caseId, ctx.userId],
      );
      if (!caseCheck.rows[0]) {
        throw new Error("Case not found or access denied.");
      }

      await client.query(
        `INSERT INTO public.retention_policies (
           case_id, owner_id, policy, legal_hold_reason, expires_at, updated_by
         )
         VALUES ($1, $2, $3, $4, $5, $2)
         ON CONFLICT (case_id) DO UPDATE
         SET policy = EXCLUDED.policy,
             legal_hold_reason = EXCLUDED.legal_hold_reason,
             expires_at = EXCLUDED.expires_at,
             updated_by = EXCLUDED.updated_by`,
        [
          params.caseId,
          ctx.userId,
          parsed.policy,
          parsed.policy === "LEGAL_HOLD" ? (parsed.legalHoldReason ?? "").trim() : "",
          expiresAt,
        ],
      );

      await appendAuditEvent(client, {
        caseId: params.caseId,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "retention.updated",
        summary: `Updated retention policy to ${parsed.policy}`,
        details: { policy: parsed.policy, expiresAt },
      });
    },
    pool,
  );

  return getCaseRetentionState(ctx, params.caseId, pool);
}

/**
 * Explicitly retains an approved artifact in server-side private storage.
 * If the database transaction fails, the newly stored file is deleted so storage
 * never diverges silently from database records.
 */
export async function retainExplicitMediaArtifact(
  ctx: AuthenticatedContext,
  params: {
    caseId: string;
    originalName: string;
    mimeType: string;
    bytes: Uint8Array;
    scanStatus?: MediaScanStatus;
  },
  options: {
    pool?: DbPoolLike;
    storage?: StorageAdapter;
    simulateDbFailureAfterWrite?: boolean;
  } = {},
): Promise<CaseRetentionState> {
  const pool = options.pool ?? getDatabasePool();
  const storage = options.storage ?? getPrivateStorageAdapter(pool);

  assertServerPermission(ctx, "media:retain");
  enforceRateLimit(`pg:media:retain:${ctx.userId}`, 10, 60_000);

  if (params.bytes.byteLength === 0 || params.bytes.byteLength > MAX_MEDIA_BYTES) {
    throw new Error(`Artifact size must be between 1 and ${MAX_MEDIA_BYTES} bytes.`);
  }

  // Verify ownership and non-ZERO_RETENTION before writing any bytes to private storage.
  await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const check = await client.query<{ id: string }>(
        `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
        [params.caseId, ctx.userId],
      );
      if (!check.rows[0]) {
        throw new Error("Case not found or access denied.");
      }
      const pol = await client.query<{ policy: RetentionPolicy }>(
        `SELECT policy FROM public.retention_policies WHERE case_id = $1 AND owner_id = $2`,
        [params.caseId, ctx.userId],
      );
      if ((pol.rows[0]?.policy ?? "ZERO_RETENTION") === "ZERO_RETENTION") {
        throw new Error(
          "Zero-Retention policy is active; switch policy away from ZERO_RETENTION before retaining artifacts.",
        );
      }
    },
    pool,
  );

  const prepared =
    storage instanceof PostgresByteaStorageAdapter
      ? storage.prepareObject({
          userId: ctx.userId,
          caseId: params.caseId,
          originalName: params.originalName,
          bytes: params.bytes,
          mimeType: params.mimeType,
          maxBytes: MAX_MEDIA_BYTES,
        })
      : null;

  const stored = prepared
    ? {
        storageBackend: prepared.storageBackend,
        storageKey: prepared.storageKey,
        sizeBytes: prepared.sizeBytes,
        sha256: prepared.sha256,
      }
    : await storage.putObject({
        userId: ctx.userId,
        caseId: params.caseId,
        originalName: params.originalName,
        bytes: params.bytes,
        mimeType: params.mimeType,
        maxBytes: MAX_MEDIA_BYTES,
      });

  const supersededKeys: string[] = [];

  try {
    await withAuthenticatedTransaction(
      { userId: ctx.userId, role: ctx.role },
      async (client) => {
        if (options.simulateDbFailureAfterWrite) {
          throw new Error("Simulated DB failure after private storage write.");
        }
        const existingActive = await client.query<{ storage_key: string }>(
          `SELECT storage_key
           FROM public.media_assets
           WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'RETAINED'
           FOR UPDATE`,
          [params.caseId, ctx.userId],
        );
        for (const row of existingActive.rows) {
          supersededKeys.push(row.storage_key);
        }
        if (supersededKeys.length > 0) {
          await client.query(
            `UPDATE public.media_assets
             SET retention_state = 'PURGED', purged_at = now()
             WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'RETAINED'`,
            [params.caseId, ctx.userId],
          );
          await client.query(
            `DELETE FROM public.media_artifact_blobs
             WHERE storage_key = ANY($1::text[]) AND owner_id = $2`,
            [supersededKeys, ctx.userId],
          );
        }
        await client.query(
          `INSERT INTO public.media_assets (
             case_id, owner_id, storage_backend, storage_key, original_name,
             mime_type, size_bytes, sha256, scan_status, retention_state
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'RETAINED')`,
          [
            params.caseId,
            ctx.userId,
            stored.storageBackend,
            stored.storageKey,
            params.originalName.slice(0, 260),
            (params.mimeType || "application/octet-stream").slice(0, 120),
            stored.sizeBytes,
            stored.sha256,
            params.scanStatus ?? "CLEAN",
          ],
        );

        if (prepared) {
          await client.query(
            `INSERT INTO public.media_artifact_blobs (
               storage_key, owner_id, content_bytea, size_bytes, sha256, mime_type
             )
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              stored.storageKey,
              ctx.userId,
              Buffer.from(params.bytes),
              stored.sizeBytes,
              stored.sha256,
              prepared.mimeType,
            ],
          );
        }

        await appendAuditEvent(client, {
          caseId: params.caseId,
          ownerId: ctx.userId,
          actorId: ctx.userId,
          actorName: ctx.displayName,
          actorRole: ctx.role,
          eventType: "media.retained",
          summary: `Retained artifact "${params.originalName}" in private PostgreSQL storage`,
          details: {
            storageKey: stored.storageKey,
            storageBackend: stored.storageBackend,
            sizeBytes: stored.sizeBytes,
            sha256: stored.sha256,
            replacedPreviousCount: supersededKeys.length,
          },
        });
      },
      pool,
    );
  } catch (error) {
    if (!prepared) {
      await storage.deleteObject(stored.storageKey).catch(() => undefined);
    }
    throw error;
  }

  if (!prepared) {
    for (const oldKey of supersededKeys) {
      await storage.deleteObject(oldKey).catch(() => undefined);
    }
  }

  return getCaseRetentionState(ctx, params.caseId, pool);
}

export async function purgeRetainedMediaArtifact(
  ctx: AuthenticatedContext,
  caseId: string,
  options: {
    pool?: DbPoolLike;
    storage?: StorageAdapter;
  } = {},
): Promise<CaseRetentionState> {
  const pool = options.pool ?? getDatabasePool();
  const storage = options.storage ?? getPrivateStorageAdapter();

  assertServerPermission(ctx, "media:delete");
  enforceRateLimit(`pg:media:purge:${ctx.userId}`, 15, 60_000);

  const keysToDelete: string[] = [];

  // Phase 1: Lock case/policy/assets, enforce Legal Hold, stage RETAINED -> PENDING_PURGE.
  await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const check = await client.query<{ id: string }>(
        `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );
      if (!check.rows[0]) {
        throw new Error("Case not found or access denied.");
      }
      const pol = await client.query<{ policy: RetentionPolicy }>(
        `SELECT policy FROM public.retention_policies WHERE case_id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );
      if (pol.rows[0]?.policy === "LEGAL_HOLD") {
        throw new Error("Artifact purge is blocked while Legal Hold is active.");
      }

      const active = await client.query<{ id: string; storage_key: string }>(
        `SELECT id, storage_key
         FROM public.media_assets
         WHERE case_id = $1 AND owner_id = $2 AND retention_state IN ('RETAINED', 'PENDING_PURGE')
         FOR UPDATE`,
        [caseId, ctx.userId],
      );
      for (const row of active.rows) {
        keysToDelete.push(row.storage_key);
      }

      if (keysToDelete.length > 0) {
        await client.query(
          `UPDATE public.media_assets
           SET retention_state = 'PENDING_PURGE'
           WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'RETAINED'`,
          [caseId, ctx.userId],
        );
      }
    },
    pool,
  );

  // Phase 2: Delete storage objects before marking database rows PURGED.
  for (const key of keysToDelete) {
    await storage.deleteObject(key);
  }

  // Phase 3: Finalize PURGED status and append immutable audit event.
  await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      await client.query(
        `UPDATE public.media_assets
         SET retention_state = 'PURGED', purged_at = now()
         WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'PENDING_PURGE'`,
        [caseId, ctx.userId],
      );
      await client.query(
        `UPDATE public.retention_policies
         SET auto_purged_at = now(), updated_by = $2
         WHERE case_id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );

      await appendAuditEvent(client, {
        caseId,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "media.purged",
        summary: `Purged ${keysToDelete.length} retained artifact(s) from private storage`,
        details: { purgedCount: keysToDelete.length, storageBackend: storage.backendId },
      });
    },
    pool,
  );

  return getCaseRetentionState(ctx, caseId, pool);
}

export async function readOwnedPrivateArtifact(
  ctx: AuthenticatedContext,
  caseId: string,
  storageKey: string,
  options: { pool?: DbPoolLike; storage?: StorageAdapter } = {},
): Promise<{ bytes: Uint8Array; originalName: string; mimeType: string; sha256: string }> {
  const pool = options.pool ?? getDatabasePool();
  const storage = options.storage ?? getPrivateStorageAdapter();

  const asset = await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const res = await client.query<{
        original_name: string;
        mime_type: string;
        storage_key: string;
        sha256: string;
      }>(
        `SELECT original_name, mime_type, storage_key, sha256
         FROM public.media_assets
         WHERE case_id = $1 AND owner_id = $2 AND storage_key = $3 AND retention_state = 'RETAINED'`,
        [caseId, ctx.userId, storageKey],
      );
      return res.rows[0] ?? null;
    },
    pool,
  );

  if (!asset) {
    throw new Error("Retained artifact not found or access denied.");
  }

  const bytes = await storage.readObject(asset.storage_key);
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== asset.sha256) {
    throw new Error("Private artifact integrity verification failed: SHA-256 mismatch.");
  }
  return {
    bytes,
    originalName: asset.original_name,
    mimeType: asset.mime_type,
    sha256: actualSha256,
  };
}

export async function getCaseVaultBundleFromDb(
  ctx: AuthenticatedContext,
  caseId: string,
  pool: DbPoolLike = getDatabasePool(),
  requestedReportId?: string | null,
): Promise<CaseVaultBundle> {
  // Resolve dynamic module import before opening a DB transaction so we never
  // hold a pooled PostgreSQL connection across module evaluation.
  const { parseForensicAnalysisReport } = await import("../../src/lib/forensic-engine");

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const historyRes = await client.query<{
        id: string;
        report_id: string;
        file_name: string;
        sha256: string;
        outcome: "INCONCLUSIVE";
        evidence_summary: Record<string, string | number | boolean | null> | null;
        analyzed_at: Date | string;
        created_at: Date | string;
      }>(
        `SELECT id, report_id, file_name, sha256, outcome, evidence_summary, analyzed_at, created_at
         FROM public.forensic_reports
         WHERE case_id = $1 AND owner_id = $2
         ORDER BY created_at DESC, analyzed_at DESC
         LIMIT 50`,
        [caseId, ctx.userId],
      );

      const selectedMeta =
        (requestedReportId
          ? historyRes.rows.find((row) => row.report_id === requestedReportId)
          : undefined) ??
        historyRes.rows[0] ??
        null;

      const reportRes = selectedMeta
        ? await client.query<{
            id: string;
            report_id: string;
            report_payload: unknown;
            evidence_summary: Record<string, string | number | boolean | null> | null;
          }>(
            `SELECT id, report_id, report_payload, evidence_summary
             FROM public.forensic_reports
             WHERE id = $1 AND case_id = $2 AND owner_id = $3
             LIMIT 1`,
            [selectedMeta.id, caseId, ctx.userId],
          )
        : { rows: [] };

      const evidenceRowsRes = selectedMeta
        ? await client.query<{
            evidence_id: string;
            schema_version: string;
            branch: string;
            category: string;
            status: string;
            quality_status: string;
            method_id: string;
            method_version: string;
            evaluation_status: string;
            start_sec: number | null;
            end_sec: number | null;
            summary: string;
            metadata: Record<string, unknown> | null;
          }>(
            `SELECT evidence_id, schema_version, branch, category, status, quality_status,
                    method_id, method_version, evaluation_status, start_sec, end_sec, summary, metadata
             FROM public.evidence_metadata_records
             WHERE forensic_report_pk = $1 AND case_id = $2 AND owner_id = $3
             ORDER BY start_sec ASC NULLS LAST, evidence_id ASC
             LIMIT 250`,
            [selectedMeta.id, caseId, ctx.userId],
          )
        : { rows: [] };

      const policyRes = await client.query<{
        policy: RetentionPolicy;
        legal_hold_reason: string;
        expires_at: Date | string | null;
        updated_at: Date | string;
        auto_purged_at: Date | string | null;
      }>(
        `SELECT policy, legal_hold_reason, expires_at, updated_at, auto_purged_at
         FROM public.retention_policies
         WHERE case_id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );
      const mediaRes = await client.query<{
        storage_key: string;
        original_name: string;
        size_bytes: string | number;
        sha256: string;
        scan_status: MediaScanStatus;
      }>(
        `SELECT storage_key, original_name, size_bytes, sha256, scan_status
         FROM public.media_assets
         WHERE case_id = $1 AND owner_id = $2 AND retention_state = 'RETAINED'
         ORDER BY created_at DESC
         LIMIT 1`,
        [caseId, ctx.userId],
      );
      const decisionsRes = await client.query<{
        id: string;
        decision: ReviewDecisionRecord["decision"];
        comment: string;
        reason_code: string;
        reviewer_id: string;
        reviewer_name: string;
        reviewer_role: UserRole;
        previous_status: ReviewDecisionRecord["previousStatus"];
        next_status: ReviewDecisionRecord["nextStatus"];
        report_sha256: string | null;
        created_at: Date | string;
      }>(
        `SELECT id, decision, comment, reason_code, reviewer_id, reviewer_name,
                reviewer_role, previous_status, next_status, report_sha256, created_at
         FROM public.review_decisions
         WHERE case_id = $1 AND owner_id = $2
         ORDER BY created_at DESC
         LIMIT 100`,
        [caseId, ctx.userId],
      );
      const auditRows = await listAuditEventsForCase(client, caseId, 100);

      const forensicReport = reportRes.rows[0]
        ? parseForensicAnalysisReport(reportRes.rows[0].report_payload)
        : null;
      const savedEvidenceRecords: SavedEvidenceMetadataRecord[] = evidenceRowsRes.rows.map((r) => ({
        id: r.evidence_id,
        schemaVersion: r.schema_version,
        branch: r.branch,
        category: r.category,
        status: r.status,
        qualityStatus: r.quality_status,
        methodId: r.method_id,
        methodVersion: r.method_version,
        evaluationStatus: r.evaluation_status,
        startSec: r.start_sec === null || r.start_sec === undefined ? null : Number(r.start_sec),
        endSec: r.end_sec === null || r.end_sec === undefined ? null : Number(r.end_sec),
        summary: r.summary,
        metadata:
          r.metadata && typeof r.metadata === "object"
            ? (Object.fromEntries(
                Object.entries(r.metadata).map(([k, v]) => [
                  k,
                  typeof v === "string" ||
                  typeof v === "number" ||
                  typeof v === "boolean" ||
                  v === null
                    ? v
                    : String(v),
                ]),
              ) as Record<string, string | number | boolean | null>)
            : {},
      }));
      const savedEvidenceSummary = parseSavedEvidenceSummary(
        reportRes.rows[0]?.evidence_summary,
        savedEvidenceRecords.length,
      );
      const reportHistory: SavedReportHistoryItem[] = historyRes.rows.map((r, index) => ({
        id: r.id,
        reportId: r.report_id,
        fileName: r.file_name,
        sha256: r.sha256,
        outcome: r.outcome,
        analyzedAt:
          r.analyzed_at instanceof Date ? r.analyzed_at.toISOString() : String(r.analyzed_at),
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        isLatest: index === 0,
        evidenceSummary: parseSavedEvidenceSummary(r.evidence_summary),
      }));

      const p = policyRes.rows[0];
      const m = mediaRes.rows[0];
      const retention: CaseRetentionState = {
        policy: p?.policy ?? "ZERO_RETENTION",
        legalHoldReason: p?.legal_hold_reason ?? "",
        expiresAt:
          p?.expires_at instanceof Date
            ? p.expires_at.toISOString()
            : p?.expires_at
              ? String(p.expires_at)
              : null,
        retainedMediaPath: m?.storage_key ?? null,
        retainedMediaName: m?.original_name ?? null,
        retainedMediaBytes: m ? Number(m.size_bytes) : 0,
        retainedMediaSha256: m?.sha256 ?? null,
        scanStatus: m?.scan_status ?? "NOT_RETAINED",
        updatedAt:
          p?.updated_at instanceof Date
            ? p.updated_at.toISOString()
            : p?.updated_at
              ? String(p.updated_at)
              : DEFAULT_RETENTION_UPDATED_AT,
        autoPurgedAt:
          p?.auto_purged_at instanceof Date
            ? p.auto_purged_at.toISOString()
            : p?.auto_purged_at
              ? String(p.auto_purged_at)
              : null,
      };

      const decisions: ReviewDecisionRecord[] = decisionsRes.rows.map((r) => ({
        id: r.id,
        decision: r.decision,
        comment: r.comment,
        reasonCode: r.reason_code,
        reviewerId: r.reviewer_id,
        reviewerName: r.reviewer_name,
        reviewerRole: r.reviewer_role,
        previousStatus: r.previous_status,
        nextStatus: r.next_status,
        reportSha256: r.report_sha256,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      }));

      const auditTrail: VaultAuditEntry[] = auditRows.map((entry) => ({
        id: entry.id,
        action: mapAuditAction(entry.event_type),
        actorId: entry.actor_id ?? ctx.userId,
        actorName: entry.actor_name || ctx.displayName,
        actorRole: (entry.actor_role as UserRole | "SYSTEM") || "SYSTEM",
        summary: entry.summary || entry.event_type,
        metadata: entry.details as Record<string, string | number | boolean | null>,
        createdAt: entry.created_at,
      }));

      return {
        forensicReport,
        legacyForensicReport: false,
        savedEvidenceSummary,
        savedEvidenceRecords,
        reportHistory,
        selectedReportId: selectedMeta?.report_id ?? null,
        retention,
        decisions,
        auditTrail,
      };
    },
    pool,
  );
}

/**
 * Loads the retention inventory page for up to 24 owned cases in a single database
 * transaction instead of opening N*4 parallel connections against pg.Pool.
 */
export async function loadWorkspaceVaultInventoryFromDb(
  ctx: AuthenticatedContext,
  cases: {
    id: string;
    title: string;
    status: "OPEN" | "ANALYZING" | "PENDING_REVIEW" | "CLOSED";
  }[],
  pool: DbPoolLike = getDatabasePool(),
): Promise<
  {
    caseId: string;
    caseTitle: string;
    caseStatus: "OPEN" | "ANALYZING" | "PENDING_REVIEW" | "CLOSED";
    retention: CaseRetentionState;
    hasForensicReport: boolean;
    latestDecision: ReviewDecisionRecord | null;
    auditCount: number;
  }[]
> {
  if (cases.length === 0) return [];
  const caseIds = cases.map((c) => c.id);

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const policiesRes = await client.query<{
        case_id: string;
        policy: RetentionPolicy;
        legal_hold_reason: string;
        expires_at: Date | string | null;
        updated_at: Date | string;
        auto_purged_at: Date | string | null;
      }>(
        `SELECT case_id, policy, legal_hold_reason, expires_at, updated_at, auto_purged_at
         FROM public.retention_policies
         WHERE owner_id = $1 AND case_id = ANY($2::uuid[])`,
        [ctx.userId, caseIds],
      );
      const mediaRes = await client.query<{
        case_id: string;
        storage_key: string;
        original_name: string;
        size_bytes: string | number;
        sha256: string;
        scan_status: MediaScanStatus;
      }>(
        `SELECT DISTINCT ON (case_id)
                case_id, storage_key, original_name, size_bytes, sha256, scan_status
         FROM public.media_assets
         WHERE owner_id = $1 AND case_id = ANY($2::uuid[]) AND retention_state = 'RETAINED'
         ORDER BY case_id, created_at DESC`,
        [ctx.userId, caseIds],
      );
      const reportsRes = await client.query<{ case_id: string }>(
        `SELECT DISTINCT case_id
         FROM public.forensic_reports
         WHERE owner_id = $1 AND case_id = ANY($2::uuid[])`,
        [ctx.userId, caseIds],
      );
      const decisionsRes = await client.query<{
        case_id: string;
        id: string;
        decision: ReviewDecisionRecord["decision"];
        comment: string;
        reason_code: string;
        reviewer_id: string;
        reviewer_name: string;
        reviewer_role: UserRole;
        previous_status: ReviewDecisionRecord["previousStatus"];
        next_status: ReviewDecisionRecord["nextStatus"];
        report_sha256: string | null;
        created_at: Date | string;
      }>(
        `SELECT DISTINCT ON (case_id)
                case_id, id, decision, comment, reason_code, reviewer_id, reviewer_name,
                reviewer_role, previous_status, next_status, report_sha256, created_at
         FROM public.review_decisions
         WHERE owner_id = $1 AND case_id = ANY($2::uuid[])
         ORDER BY case_id, created_at DESC`,
        [ctx.userId, caseIds],
      );
      const auditsRes = await client.query<{ case_id: string; cnt: string | number }>(
        `SELECT case_id, COUNT(*)::int AS cnt
         FROM public.audit_events
         WHERE owner_id = $1 AND case_id = ANY($2::uuid[])
         GROUP BY case_id`,
        [ctx.userId, caseIds],
      );

      const policyByCase = new Map(policiesRes.rows.map((r) => [r.case_id, r]));
      const mediaByCase = new Map(mediaRes.rows.map((r) => [r.case_id, r]));
      const reportSet = new Set(reportsRes.rows.map((r) => r.case_id));
      const decisionByCase = new Map(decisionsRes.rows.map((r) => [r.case_id, r]));
      const auditCountByCase = new Map(auditsRes.rows.map((r) => [r.case_id, Number(r.cnt)]));

      return cases.map((c) => {
        const p = policyByCase.get(c.id);
        const m = mediaByCase.get(c.id);
        const d = decisionByCase.get(c.id);
        return {
          caseId: c.id,
          caseTitle: c.title,
          caseStatus: c.status,
          retention: {
            policy: p?.policy ?? "ZERO_RETENTION",
            legalHoldReason: p?.legal_hold_reason ?? "",
            expiresAt:
              p?.expires_at instanceof Date
                ? p.expires_at.toISOString()
                : p?.expires_at
                  ? String(p.expires_at)
                  : null,
            retainedMediaPath: m?.storage_key ?? null,
            retainedMediaName: m?.original_name ?? null,
            retainedMediaBytes: m ? Number(m.size_bytes) : 0,
            retainedMediaSha256: m?.sha256 ?? null,
            scanStatus: m?.scan_status ?? "NOT_RETAINED",
            updatedAt:
              p?.updated_at instanceof Date
                ? p.updated_at.toISOString()
                : p?.updated_at
                  ? String(p.updated_at)
                  : DEFAULT_RETENTION_UPDATED_AT,
            autoPurgedAt:
              p?.auto_purged_at instanceof Date
                ? p.auto_purged_at.toISOString()
                : p?.auto_purged_at
                  ? String(p.auto_purged_at)
                  : null,
          },
          hasForensicReport: reportSet.has(c.id),
          latestDecision: d
            ? {
                id: d.id,
                decision: d.decision,
                comment: d.comment,
                reasonCode: d.reason_code,
                reviewerId: d.reviewer_id,
                reviewerName: d.reviewer_name,
                reviewerRole: d.reviewer_role,
                previousStatus: d.previous_status,
                nextStatus: d.next_status,
                reportSha256: d.report_sha256,
                createdAt:
                  d.created_at instanceof Date ? d.created_at.toISOString() : String(d.created_at),
              }
            : null,
          auditCount: auditCountByCase.get(c.id) ?? 0,
        };
      });
    },
    pool,
  );
}
