import { assertServerPermission, type AuthenticatedContext } from "../auth/auth";
import { getDatabasePool, withAuthenticatedTransaction, type DbPoolLike } from "../db/pool";
import {
  parseForensicAnalysisReport,
  type ForensicAnalysisReport,
} from "../../src/lib/forensic-engine";
import { EvidenceBundleSchema, type EvidenceBundle } from "../../src/lib/forensic/evidence-schema";
import { enforceRateLimit } from "../../src/lib/security";
import { appendAuditEvent } from "./audit.repository";

export interface SavedForensicReportRow {
  id: string;
  case_id: string;
  report_id: string;
  file_name: string;
  sha256: string;
  outcome: "INCONCLUSIVE";
  report_payload: ForensicAnalysisReport;
  evidence_summary: Record<string, string | number | boolean | null>;
  analyzed_at: string;
  created_at: string;
}

export async function saveForensicReportMetadata(
  ctx: AuthenticatedContext,
  params: {
    caseId: string;
    report: unknown;
    evidenceBundle?: unknown;
  },
  pool: DbPoolLike = getDatabasePool(),
): Promise<SavedForensicReportRow> {
  assertServerPermission(ctx, "analysis:run");
  enforceRateLimit(`pg:forensic:save:${ctx.userId}`, 30, 60_000);

  const parsedReport = parseForensicAnalysisReport(params.report);
  if (!parsedReport) {
    throw new Error("Invalid forensic report payload or unsupported authenticity outcome.");
  }

  let parsedBundle: EvidenceBundle | null = null;
  if (params.evidenceBundle !== undefined && params.evidenceBundle !== null) {
    parsedBundle = EvidenceBundleSchema.parse(params.evidenceBundle);
  }

  const faceCoverageRec = parsedBundle?.evidence.find(
    (e) =>
      e.branch === "FACE_MOTION" &&
      (e.measurement.metric === "face_visible_sample_fraction" ||
        e.id === "face-visible-sample-fraction"),
  );
  const faceVisibleSampleFraction =
    typeof faceCoverageRec?.measurement.value === "number"
      ? faceCoverageRec.measurement.value
      : null;
  const rppgRec = parsedBundle?.evidence.find(
    (e) =>
      e.branch === "RPPG" &&
      (e.category === "rppg_processing_summary" || e.category === "rppg_acquisition_summary"),
  );

  const evidenceSummary: Record<string, string | number | boolean | null> = parsedBundle
    ? {
        schemaVersion: parsedBundle.schemaVersion,
        totalRecords: parsedBundle.evidence.length,
        availableCount: parsedBundle.evidence.filter((e) => e.status === "AVAILABLE").length,
        unavailableCount: parsedBundle.evidence.filter((e) => e.status === "UNAVAILABLE").length,
        insufficientQualityCount: parsedBundle.evidence.filter(
          (e) => e.status === "INSUFFICIENT_QUALITY",
        ).length,
        inconclusiveCount: parsedBundle.evidence.filter((e) => e.status === "INCONCLUSIVE").length,
        ruleTracesCount: parsedBundle.ruleTraces.length,
        persistedRecordCount: Math.min(250, parsedBundle.evidence.length),
        faceVisibleSampleFraction,
        rppgStatus: rppgRec?.status ?? null,
        rppgReason: rppgRec?.explanation.summary?.slice(0, 400) ?? null,
        silentWindowFraction: parsedReport.quality.audio.silentWindowFraction,
      }
    : {
        silentWindowFraction: parsedReport.quality.audio.silentWindowFraction,
      };

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const caseCheck = await client.query<{ id: string }>(
        `SELECT id FROM public.cases WHERE id = $1 AND owner_id = $2`,
        [params.caseId, ctx.userId],
      );
      if (!caseCheck.rows[0]) {
        throw new Error("Case not found or access denied.");
      }

      const inserted = await client.query<{
        id: string;
        case_id: string;
        report_id: string;
        file_name: string;
        sha256: string;
        outcome: "INCONCLUSIVE";
        report_payload: ForensicAnalysisReport;
        evidence_summary: Record<string, string | number | boolean | null>;
        analyzed_at: Date | string;
        created_at: Date | string;
      }>(
        `INSERT INTO public.forensic_reports (
           case_id, owner_id, report_id, file_name, mime_type, size_bytes,
           sha256, outcome, report_payload, evidence_summary, analyzed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)
         ON CONFLICT (case_id, report_id) DO UPDATE
         SET report_payload = EXCLUDED.report_payload,
             evidence_summary = EXCLUDED.evidence_summary,
             analyzed_at = EXCLUDED.analyzed_at
         RETURNING id, case_id, report_id, file_name, sha256, outcome, report_payload, evidence_summary, analyzed_at, created_at`,
        [
          params.caseId,
          ctx.userId,
          parsedReport.reportId,
          parsedReport.fileName.slice(0, 260),
          parsedReport.mimeType.slice(0, 120),
          parsedReport.fileSizeBytes,
          parsedReport.sha256,
          parsedReport.interpretation.outcome,
          JSON.stringify(parsedReport),
          JSON.stringify(evidenceSummary),
          parsedReport.analyzedAt,
        ],
      );
      const reportRow = inserted.rows[0]!;

      if (parsedBundle) {
        // Persist bounded metadata provenance records (never raw pixels, frames, or waveforms).
        await client.query(
          `DELETE FROM public.evidence_metadata_records WHERE forensic_report_pk = $1`,
          [reportRow.id],
        );
        for (const rec of parsedBundle.evidence.slice(0, 250)) {
          await client.query(
            `INSERT INTO public.evidence_metadata_records (
               forensic_report_pk, case_id, owner_id, evidence_id, schema_version,
               branch, category, status, quality_status, method_id, method_version,
               evaluation_status, start_sec, end_sec, summary, metadata
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)`,
            [
              reportRow.id,
              params.caseId,
              ctx.userId,
              rec.id,
              rec.schemaVersion,
              rec.branch,
              rec.category,
              rec.status,
              rec.quality.status,
              rec.method.id,
              rec.method.version,
              rec.method.evaluationStatus,
              rec.sourceInterval?.startSec ?? null,
              rec.sourceInterval?.endSec ?? null,
              rec.explanation.summary.slice(0, 1000),
              JSON.stringify({
                metric: rec.measurement.metric,
                unit: rec.measurement.unit,
                hasValue: rec.measurement.value !== null,
                clockId: rec.sourceInterval?.timeBase.clockId ?? null,
                clockOrigin: rec.sourceInterval?.timeBase.origin ?? null,
              }),
            ],
          );
        }
      }

      await appendAuditEvent(client, {
        caseId: params.caseId,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "forensic.analyzed",
        summary: `Saved forensic metadata report ${parsedReport.reportId} (${parsedReport.interpretation.outcome})`,
        details: {
          reportId: parsedReport.reportId,
          sha256: parsedReport.sha256,
          outcome: parsedReport.interpretation.outcome,
        },
      });

      return {
        ...reportRow,
        analyzed_at:
          reportRow.analyzed_at instanceof Date
            ? reportRow.analyzed_at.toISOString()
            : String(reportRow.analyzed_at),
        created_at:
          reportRow.created_at instanceof Date
            ? reportRow.created_at.toISOString()
            : String(reportRow.created_at),
      };
    },
    pool,
  );
}

export async function getLatestForensicReportForCase(
  ctx: AuthenticatedContext,
  caseId: string,
  pool: DbPoolLike = getDatabasePool(),
): Promise<ForensicAnalysisReport | null> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const res = await client.query<{ report_payload: unknown }>(
        `SELECT report_payload
         FROM public.forensic_reports
         WHERE case_id = $1 AND owner_id = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [caseId, ctx.userId],
      );
      if (!res.rows[0]) return null;
      return parseForensicAnalysisReport(res.rows[0].report_payload);
    },
    pool,
  );
}
