import { queryOptions } from "@tanstack/react-query";

import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import type { EvidenceBundle } from "@/lib/forensic/evidence-schema";
import {
  pgGetCaseVaultServerFn,
  pgLoadWorkspaceVaultInventoryServerFn,
  pgPurgeRetainedMediaServerFn,
  pgRecordReportExportServerFn,
  pgRecordReviewDecisionServerFn,
  pgRetainExplicitMediaServerFn,
  pgSaveForensicReportServerFn,
  pgUpdateRetentionPolicyServerFn,
} from "@/lib/postgres-workflows";
import type { CaseStatus } from "@/lib/meetshield-data";
import type { UserRole } from "@/lib/rbac";
import type { MediaScanStatus, RetentionPolicy } from "@/lib/security";

export type ReviewDecisionType = "APPROVE" | "REJECT" | "FLAG" | "ESCALATE";

export type ReviewDecisionRecord = {
  id: string;
  decision: ReviewDecisionType;
  comment: string;
  reasonCode: string;
  reviewerId: string;
  reviewerName: string;
  reviewerRole: UserRole;
  previousStatus: CaseStatus;
  nextStatus: CaseStatus;
  reportSha256: string | null;
  createdAt: string;
};

export type CaseRetentionState = {
  policy: RetentionPolicy;
  legalHoldReason: string;
  expiresAt: string | null;
  retainedMediaPath: string | null;
  retainedMediaName: string | null;
  retainedMediaBytes: number;
  retainedMediaSha256: string | null;
  scanStatus: MediaScanStatus | "NOT_RETAINED";
  updatedAt: string;
  autoPurgedAt: string | null;
};

export type VaultAuditAction =
  | "case.created"
  | "case.updated"
  | "forensic.analyzed"
  | "retention.updated"
  | "media.retained"
  | "media.purged"
  | "media.auto_expired"
  | "review.decided"
  | "report.exported"
  | "challenge.captured"
  | "user.role_assigned"
  | "storage.consistency_checked"
  | (string & {});

export type VaultAuditEntry = {
  id: string;
  action: VaultAuditAction;
  actorId: string;
  actorName: string;
  actorRole: UserRole | "SYSTEM";
  summary: string;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
};

export type SavedEvidenceSummary = {
  schemaVersion: string;
  totalRecords: number;
  availableCount: number;
  unavailableCount: number;
  insufficientQualityCount: number;
  inconclusiveCount: number;
  ruleTracesCount: number;
  persistedRecordCount?: number | undefined;
  faceVisibleSampleFraction?: number | null | undefined;
  rppgStatus?: string | null | undefined;
  rppgReason?: string | null | undefined;
  silentWindowFraction?: number | null | undefined;
};

export type SavedEvidenceMetadataRecord = {
  id: string;
  schemaVersion: string;
  branch: string;
  category: string;
  status: string;
  qualityStatus: string;
  methodId: string;
  methodVersion: string;
  evaluationStatus: string;
  startSec: number | null;
  endSec: number | null;
  summary: string;
  metadata: Record<string, string | number | boolean | null>;
};

export type SavedReportHistoryItem = {
  id: string;
  reportId: string;
  fileName: string;
  sha256: string;
  outcome: "INCONCLUSIVE";
  analyzedAt: string;
  createdAt: string;
  isLatest: boolean;
  evidenceSummary: SavedEvidenceSummary | null;
};

export type CaseVaultBundle = {
  forensicReport: ForensicAnalysisReport | null;
  legacyForensicReport: boolean;
  savedEvidenceSummary?: SavedEvidenceSummary | null | undefined;
  savedEvidenceRecords?: SavedEvidenceMetadataRecord[] | undefined;
  reportHistory?: SavedReportHistoryItem[] | undefined;
  selectedReportId?: string | null | undefined;
  retention: CaseRetentionState;
  decisions: ReviewDecisionRecord[];
  auditTrail: VaultAuditEntry[];
};

export function computeExpiryIso(policy: RetentionPolicy, fromDate = new Date()): string | null {
  const msDay = 24 * 60 * 60 * 1000;
  switch (policy) {
    case "ZERO_RETENTION":
    case "LEGAL_HOLD":
      return null;
    case "30_DAYS":
      return new Date(fromDate.getTime() + 30 * msDay).toISOString();
    case "90_DAYS":
      return new Date(fromDate.getTime() + 90 * msDay).toISOString();
    case "1_YEAR":
      return new Date(fromDate.getTime() + 365 * msDay).toISOString();
  }
}

export function retentionPolicyLabel(policy: RetentionPolicy): string {
  switch (policy) {
    case "ZERO_RETENTION":
      return "Zero-Retention (On-device only)";
    case "30_DAYS":
      return "30-Day Retention Policy";
    case "90_DAYS":
      return "90-Day Retention Policy";
    case "1_YEAR":
      return "1-Year Retention Policy";
    case "LEGAL_HOLD":
      return "Legal Hold (Purge Blocked)";
  }
}

export async function loadCaseVaultBundle(
  _userId: string,
  caseId: string,
  reportId?: string | null,
): Promise<CaseVaultBundle> {
  return pgGetCaseVaultServerFn({
    data: { caseId, ...(reportId ? { reportId } : {}) },
  });
}

export function caseVaultQueryOptions(userId: string, caseId: string, reportId?: string | null) {
  return queryOptions({
    queryKey: reportId
      ? ["meetshield", "case-vault", userId, caseId, reportId]
      : ["meetshield", "case-vault", userId, caseId],
    staleTime: 60_000,
    queryFn: () => loadCaseVaultBundle(userId, caseId, reportId),
  });
}

export async function recordReportExportInVault(params: {
  caseId: string;
  format: "PDF" | "JSON";
  reportId?: string | null | undefined;
  sha256?: string | null | undefined;
}) {
  return pgRecordReportExportServerFn({
    data: {
      caseId: params.caseId,
      format: params.format,
      reportId: params.reportId ?? undefined,
      sha256: params.sha256 ?? undefined,
    },
  });
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    let chunk = "";
    for (let j = i; j < end; j += 1) {
      chunk += String.fromCharCode(bytes[j]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

export async function saveForensicReportToVault(params: {
  userId: string;
  caseId: string;
  report: ForensicAnalysisReport;
  evidenceBundle?: EvidenceBundle | null | undefined;
}) {
  return pgSaveForensicReportServerFn({
    data: {
      caseId: params.caseId,
      report: params.report,
      evidenceBundle: params.evidenceBundle ?? undefined,
    },
  });
}

export async function updateRetentionPolicyInVault(params: {
  userId: string;
  caseId: string;
  policy: RetentionPolicy;
  legalHoldReason?: string | undefined;
  currentState: CaseRetentionState;
  actorName: string;
  actorRole: UserRole;
}): Promise<CaseRetentionState> {
  return pgUpdateRetentionPolicyServerFn({
    data: {
      caseId: params.caseId,
      policy: params.policy,
      legalHoldReason: params.legalHoldReason,
    },
  });
}

export async function retainMediaInPrivateVault(params: {
  userId: string;
  caseId: string;
  file: File;
  currentState: CaseRetentionState;
  actorName: string;
  actorRole: UserRole;
}): Promise<CaseRetentionState> {
  const buffer = await params.file.arrayBuffer();
  const contentBase64 = uint8ArrayToBase64(new Uint8Array(buffer));
  return pgRetainExplicitMediaServerFn({
    data: {
      caseId: params.caseId,
      originalName: params.file.name,
      mimeType: params.file.type || "application/octet-stream",
      contentBase64,
      scanStatus: "CLEAN",
    },
  });
}

export async function purgeRetainedMediaFromVault(params: {
  userId: string;
  caseId: string;
  currentState: CaseRetentionState;
  actorName: string;
  actorRole: UserRole;
}): Promise<CaseRetentionState> {
  return pgPurgeRetainedMediaServerFn({ data: { caseId: params.caseId } });
}

export function nextCaseStatusForDecision(decision: ReviewDecisionType): CaseStatus {
  switch (decision) {
    case "APPROVE":
    case "REJECT":
      return "CLOSED";
    case "FLAG":
    case "ESCALATE":
      return "PENDING_REVIEW";
  }
}

export async function recordReviewDecisionInVault(params: {
  userId: string;
  caseId: string;
  decision: ReviewDecisionType;
  comment: string;
  reasonCode: string;
  previousStatus: CaseStatus;
  reviewerName: string;
  reviewerRole: UserRole;
  reportSha256: string | null;
}): Promise<ReviewDecisionRecord[]> {
  return pgRecordReviewDecisionServerFn({
    data: {
      caseId: params.caseId,
      decision: params.decision,
      comment: params.comment,
      reasonCode: params.reasonCode,
      reportSha256: params.reportSha256,
    },
  });
}

export type VaultCaseSummary = {
  caseId: string;
  caseTitle: string;
  caseStatus: CaseStatus;
  retention: CaseRetentionState;
  hasForensicReport: boolean;
  latestDecision: ReviewDecisionRecord | null;
  auditCount: number;
};

export async function loadWorkspaceVaultInventory(
  _userId: string,
  cases: { id: string; title: string; status: CaseStatus }[],
): Promise<VaultCaseSummary[]> {
  return pgLoadWorkspaceVaultInventoryServerFn({ data: { cases } });
}
