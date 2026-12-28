import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  Clock3,
  Cpu,
  FileText,
  Gavel,
  HardDrive,
  History,
  LoaderCircle,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Video,
} from "lucide-react";
import { toast } from "sonner";

import { CaseStatusBadge } from "@/components/CaseStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import type { EvidenceBundle } from "@/lib/forensic/evidence-schema";
import type { RppgAcquisitionResult } from "@/lib/forensic/rppg-observation";
import type { RppgProcessingResult } from "@/lib/forensic/rppg-processing";
import type { FaceSamplingResult } from "@/lib/forensic/face-observation";
import {
  CASE_STATUSES,
  caseDetailQueryOptions,
  formatCaseReference,
  profileQueryOptions,
  updateCase,
  type CaseActivityRecord,
  type CaseStatus,
} from "@/lib/meetshield-data";
import { extractExtendedProfile, formatTimestamp, type SupportedLanguage } from "@/lib/preferences";
import { parseUserRole } from "@/lib/rbac";
import type { RetentionPolicy } from "@/lib/security";
import {
  caseVaultQueryOptions,
  purgeRetainedMediaFromVault,
  recordReportExportInVault,
  recordReviewDecisionInVault,
  retainMediaInPrivateVault,
  saveForensicReportToVault,
  updateRetentionPolicyInVault,
  type ReviewDecisionType,
} from "@/lib/vault-storage";
import {
  getLocalizedRetentionPolicyLabel,
  getLocalizedRoleMeta,
  getLocalizedCaseStatusLabel,
  workspaceText,
  type WorkspaceCopyKey,
} from "@/lib/workspace-copy";

const loadForensicAnalyzerPanel = () =>
  import("@/components/ForensicAnalyzerPanel").then((m) => ({ default: m.ForensicAnalyzerPanel }));
const loadRetentionControlsPanel = () =>
  import("@/components/RetentionControlsPanel").then((m) => ({
    default: m.RetentionControlsPanel,
  }));
const loadReviewDecisionPanel = () =>
  import("@/components/ReviewDecisionPanel").then((m) => ({ default: m.ReviewDecisionPanel }));
const loadPdfReportDialog = () =>
  import("@/components/PdfReportDialog").then((m) => ({ default: m.PdfReportDialog }));
const loadChallengeCapturePanel = () =>
  import("@/components/ChallengeCapturePanel").then((m) => ({
    default: m.ChallengeCapturePanel,
  }));

const ForensicAnalyzerPanel = lazy(loadForensicAnalyzerPanel);
const RetentionControlsPanel = lazy(loadRetentionControlsPanel);
const ReviewDecisionPanel = lazy(loadReviewDecisionPanel);
const PdfReportDialog = lazy(loadPdfReportDialog);
const ChallengeCapturePanel = lazy(loadChallengeCapturePanel);

export const Route = createFileRoute("/_authenticated/cases_/$caseId")({
  head: () => ({
    meta: [
      { title: "Case Record | MeetShield" },
      {
        name: "description",
        content: "Review and update a private MeetShield investigation case record.",
      },
      { property: "og:title", content: "Case record | MeetShield" },
      {
        property: "og:description",
        content: "Review and update a private MeetShield investigation case record.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  loader: async ({ context, params }) => {
    // Start fetching the ForensicAnalyzerPanel chunk in parallel with data queries
    // so direct loads and refreshes do not wait until React mounts <Suspense>.
    void loadForensicAnalyzerPanel();
    void context.queryClient.prefetchQuery(
      caseVaultQueryOptions(context.currentUser.id, params.caseId),
    );
    const result = await context.queryClient.ensureQueryData(
      caseDetailQueryOptions(context.currentUser.id, params.caseId),
    );
    if (!result) throw notFound();
    return result;
  },
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: CaseDetailPendingShell,
  notFoundComponent: CaseNotFoundComponent,
  component: CaseDetailPage,
});

function CaseNotFoundComponent() {
  useEffect(() => {
    document.title = "Case Not Found | MeetShield";
  }, []);

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4 py-12">
      <div className="max-w-md rounded-xl border border-border bg-card p-8 text-center shadow-lg">
        <p className="font-mono text-xs uppercase tracking-widest text-muted-foreground">
          Case unavailable · 404
        </p>
        <h1 className="mt-2 text-2xl font-semibold text-foreground">Case record not found</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          This case record could not be found, may have been removed, or you may not have access to
          view it.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Button asChild>
            <Link to="/cases">
              <ArrowLeft className="size-4" aria-hidden="true" />
              Back to case files
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/dashboard">Workspace</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

function CaseDetailPendingShell() {
  return (
    <div className="space-y-7" aria-busy="true" aria-label="Loading case record">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-5 w-24" />
      </div>
      <section className="space-y-3 border-b border-border pb-6">
        <Skeleton className="h-5 w-44" />
        <Skeleton className="h-9 w-72 max-w-full" />
        <Skeleton className="h-5 w-96 max-w-full" />
      </section>
      <TabSkeleton />
    </div>
  );
}

function TabSkeleton() {
  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-6">
      <Skeleton className="h-6 w-56" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function ForensicTabPendingShell({
  savedReport,
  savedEvidenceSummary,
  vaultPending,
}: {
  savedReport: ForensicAnalysisReport | null;
  savedEvidenceSummary: {
    totalRecords: number;
    availableCount: number;
    unavailableCount: number;
    insufficientQualityCount: number;
    inconclusiveCount: number;
  } | null;
  vaultPending: boolean;
}) {
  return (
    <div
      className="space-y-4 rounded-xl border border-border bg-card p-6"
      aria-busy="true"
      aria-label="Loading forensic analyzer"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <LoaderCircle className="size-4 animate-spin text-primary" aria-hidden="true" />
          <span>
            {savedReport
              ? "Loading interactive forensic controls..."
              : vaultPending
                ? "Loading saved vault metadata and analyzer..."
                : "Initializing local forensic analyzer..."}
          </span>
        </div>
        {savedReport ? (
          <Badge variant="outline" className="font-mono text-[10px] uppercase">
            {savedReport.interpretation.outcome}
          </Badge>
        ) : null}
      </div>

      {savedReport ? (
        <div className="grid gap-3 border-t border-border pt-4 text-xs sm:grid-cols-3">
          <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
            <p className="font-mono text-[10px] uppercase text-muted-foreground">Saved media</p>
            <p className="mt-1 truncate font-medium text-foreground">{savedReport.fileName}</p>
            <p className="mt-0.5 text-muted-foreground">
              {savedReport.mediaSpecs.durationSec.toFixed(1)}s · {savedReport.mediaSpecs.width}x
              {savedReport.mediaSpecs.height}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
            <p className="font-mono text-[10px] uppercase text-muted-foreground">Sample windows</p>
            <p className="mt-1 font-mono text-sm font-semibold text-foreground">
              {savedReport.sampling.sampleCount}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {savedReport.mediaSpecs.hasAudio ? "Audio stream present" : "No audio stream"}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
            <p className="font-mono text-[10px] uppercase text-muted-foreground">
              Saved evidence summary
            </p>
            <p className="mt-1 font-mono text-sm font-semibold text-foreground">
              {savedEvidenceSummary ? `${savedEvidenceSummary.totalRecords} records` : "Recorded"}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {savedEvidenceSummary
                ? `${savedEvidenceSummary.availableCount} available · ${savedEvidenceSummary.inconclusiveCount} inconclusive`
                : "Report persisted in PostgreSQL"}
            </p>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-3">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      )}
    </div>
  );
}

function CaseDetailPage() {
  const { currentUser } = Route.useRouteContext();
  const { caseId } = Route.useParams();
  const { data } = useSuspenseQuery(caseDetailQueryOptions(currentUser.id, caseId));
  const { data: profile } = useSuspenseQuery(profileQueryOptions(currentUser.id));
  if (!data) throw notFound();

  const ext = extractExtendedProfile(currentUser);
  const language = ext.preferences.language;
  const text = (key: WorkspaceCopyKey, values?: Record<string, string | number>) =>
    workspaceText(language, key, values);
  const queryClient = useQueryClient();

  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = data.record.title.trim();
    const displayTitle = trimmed.length > 64 ? `${trimmed.slice(0, 61)}…` : trimmed;
    document.title = `${displayTitle || workspaceText(language, "Case Record")} | MeetShield`;
  }, [data.record.title, language]);

  const vaultQuery = useQuery(caseVaultQueryOptions(currentUser.id, caseId, selectedReportId));

  const [editOpen, setEditOpen] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);
  const [pdfMounted, setPdfMounted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [lastLocalFile, setLastLocalFile] = useState<File | null>(null);
  const [sessionAnalysis, setSessionAnalysis] = useState<{
    report: ForensicAnalysisReport | null;
    evidenceBundle: EvidenceBundle | null;
    faceSampling: FaceSamplingResult | null;
    rppgAcquisition: RppgAcquisitionResult | null;
    rppgProcessing: RppgProcessingResult | null;
  }>({
    report: null,
    evidenceBundle: null,
    faceSampling: null,
    rppgAcquisition: null,
    rppgProcessing: null,
  });
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pdfTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setEditOpen(false);
    setPdfOpen(false);
    setPdfMounted(false);
    setSaving(false);
    setError("");
    setSelectedReportId(null);
    setLastLocalFile(null);
    setSessionAnalysis({
      report: null,
      evidenceBundle: null,
      faceSampling: null,
      rppgAcquisition: null,
      rppgProcessing: null,
    });
  }, [caseId]);

  const vault = vaultQuery.data ?? {
    forensicReport: null,
    legacyForensicReport: false,
    savedEvidenceSummary: null,
    savedEvidenceRecords: [],
    reportHistory: [],
    selectedReportId: null,
    retention: {
      policy: "ZERO_RETENTION" as RetentionPolicy,
      legalHoldReason: "",
      expiresAt: null,
      retainedMediaPath: null,
      retainedMediaName: null,
      retainedMediaBytes: 0,
      retainedMediaSha256: null,
      scanStatus: "NOT_RETAINED" as const,
      updatedAt: data.record.updated_at,
      autoPurgedAt: null,
    },
    decisions: [],
    auditTrail: [],
  };

  async function refreshCaseAndVault() {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["meetshield", "case-detail", currentUser.id, caseId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["meetshield", "case-vault", currentUser.id, caseId],
      }),
    ]);
    // Refresh summary lists in the background without blocking dialog close or submit feedback.
    void queryClient.invalidateQueries({ queryKey: ["meetshield", "dashboard"] });
    void queryClient.invalidateQueries({ queryKey: ["meetshield", "cases"] });
  }

  async function handleUpdate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const formData = new FormData(event.currentTarget);
    const title = String(formData.get("title") ?? "").trim();
    const sourceContext = String(formData.get("source_context") ?? "").trim();
    if (!title) {
      setError(text("Enter a case title to continue."));
      return;
    }
    setSaving(true);
    try {
      await updateCase(caseId, { title, source_context: sourceContext });
      await refreshCaseAndVault();
      setEditOpen(false);
      toast.success(text("Case file updated."));
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (/case title|at least 1|exceed 160/i.test(message)) {
        setError(message);
      } else {
        setError(text("The case could not be updated. Please try again."));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveForensicReport(report: ForensicAnalysisReport) {
    await saveForensicReportToVault({
      userId: currentUser.id,
      caseId,
      report,
      evidenceBundle: sessionAnalysis.evidenceBundle,
    });
    setSelectedReportId(report.reportId);
    await refreshCaseAndVault();
  }

  async function handleUpdateRetention(policy: RetentionPolicy, legalHoldReason?: string) {
    await updateRetentionPolicyInVault({
      userId: currentUser.id,
      caseId,
      policy,
      legalHoldReason,
      currentState: vault.retention,
      actorName: profile.display_name,
      actorRole: ext.role,
    });
    await refreshCaseAndVault();
  }

  async function handleRetainFile(file: File) {
    await retainMediaInPrivateVault({
      userId: currentUser.id,
      caseId,
      file,
      currentState: vault.retention,
      actorName: profile.display_name,
      actorRole: ext.role,
    });
    await refreshCaseAndVault();
  }

  async function handlePurgeMedia() {
    await purgeRetainedMediaFromVault({
      userId: currentUser.id,
      caseId,
      currentState: vault.retention,
      actorName: profile.display_name,
      actorRole: ext.role,
    });
    await refreshCaseAndVault();
  }

  async function handleSubmitReview(input: {
    decision: ReviewDecisionType;
    comment: string;
    reasonCode: string;
  }) {
    if (!data) return;
    await recordReviewDecisionInVault({
      userId: currentUser.id,
      caseId,
      decision: input.decision,
      comment: input.comment,
      reasonCode: input.reasonCode,
      previousStatus: data.record.status,
      reviewerName: profile.display_name,
      reviewerRole: ext.role,
      reportSha256: sessionAnalysis.report?.sha256 ?? vault.forensicReport?.sha256 ?? null,
    });
    await refreshCaseAndVault();
  }

  const caseReference = formatCaseReference(data.record.id);
  const fmt = (iso: string) =>
    formatTimestamp(iso, {
      language: ext.preferences.language,
      timezone: ext.preferences.timezone,
    });

  return (
    <div className="space-y-7">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/cases"
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" /> {text("Case files")}
        </Link>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className={getLocalizedRoleMeta(ext.role, language).badgeClass}>
            {getLocalizedRoleMeta(ext.role, language).label}
          </Badge>
          <span className="font-mono text-xs text-muted-foreground">{caseReference}</span>
        </div>
      </div>

      {/* Case Header */}
      <section className="border-b border-border pb-6">
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-start">
          <div className="min-w-0">
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <p className="font-mono text-[10px] uppercase text-primary">{text("Case record")}</p>
              <CaseStatusBadge status={data.record.status} language={language} />
              {vault.decisions[0] && (
                <Badge variant="outline" className="font-mono text-[10px]">
                  {text("Disposition: {decision}", {
                    decision: vault.decisions[0].decision,
                  })}
                </Badge>
              )}
            </div>
            <h1 className="break-words text-3xl font-semibold">{data.record.title}</h1>
            <p className="mt-3 max-w-3xl whitespace-pre-wrap text-sm leading-6 text-muted-foreground">
              {data.record.source_context || text("No incident summary has been added.")}
            </p>
          </div>
          <div className="flex w-full shrink-0 flex-wrap gap-2 sm:w-auto">
            <Button
              ref={editTriggerRef}
              type="button"
              variant="outline"
              className="w-full sm:w-auto"
              onClick={(event) => {
                editTriggerRef.current = event.currentTarget;
                setError("");
                setEditOpen(true);
              }}
            >
              <Pencil aria-hidden="true" /> {text("Edit details")}
            </Button>
            <Button
              ref={pdfTriggerRef}
              type="button"
              className="w-full sm:w-auto"
              onMouseEnter={() => void loadPdfReportDialog()}
              onFocus={() => void loadPdfReportDialog()}
              onClick={(event) => {
                pdfTriggerRef.current = event.currentTarget;
                setPdfMounted(true);
                setPdfOpen(true);
              }}
            >
              <FileText aria-hidden="true" /> {text("Export Case Summary")}
            </Button>
          </div>
        </div>
      </section>

      {/* Vault Load Error Banner (never mask backend errors as empty data) */}
      {vaultQuery.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
            <div>
              <p className="font-medium text-foreground">
                Unable to load case vault metadata from PostgreSQL.
              </p>
              <p className="text-xs text-muted-foreground">
                Saved reports, retention status, and review decisions may be incomplete until
                reloaded.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void vaultQuery.refetch()}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" /> Retry
          </Button>
        </div>
      )}

      {/* Investigation Tabs */}
      <Tabs defaultValue="forensics" className="space-y-6">
        <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1 bg-muted/50 p-1">
          <TabsTrigger
            value="forensics"
            className="max-w-full gap-2 whitespace-normal text-left"
            onMouseEnter={() => void loadForensicAnalyzerPanel()}
            onFocus={() => void loadForensicAnalyzerPanel()}
          >
            <Cpu className="size-3.5 shrink-0" aria-hidden="true" /> {text("Forensic Analysis")}
          </TabsTrigger>
          <TabsTrigger
            value="retention"
            className="max-w-full gap-2 whitespace-normal text-left"
            onMouseEnter={() => void loadRetentionControlsPanel()}
            onFocus={() => void loadRetentionControlsPanel()}
          >
            <HardDrive className="size-3.5 shrink-0" aria-hidden="true" />{" "}
            {text("Retention & Custody")}
          </TabsTrigger>
          <TabsTrigger
            value="review"
            className="max-w-full gap-2 whitespace-normal text-left"
            onMouseEnter={() => void loadReviewDecisionPanel()}
            onFocus={() => void loadReviewDecisionPanel()}
          >
            <Gavel className="size-3.5 shrink-0" aria-hidden="true" />{" "}
            {text("Review Decisions ({count})", { count: vault.decisions.length })}
          </TabsTrigger>
          <TabsTrigger value="audit" className="max-w-full gap-2 whitespace-normal text-left">
            <History className="size-3.5 shrink-0" aria-hidden="true" /> {text("Activity & Audit")}
          </TabsTrigger>
          <TabsTrigger
            value="challenge"
            className="max-w-full gap-2 whitespace-normal text-left"
            onMouseEnter={() => void loadChallengeCapturePanel()}
            onFocus={() => void loadChallengeCapturePanel()}
          >
            <Video className="size-3.5 shrink-0" aria-hidden="true" /> {text("Challenge capture")}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="forensics">
          <Suspense
            fallback={
              <ForensicTabPendingShell
                savedReport={vault.forensicReport}
                savedEvidenceSummary={vault.savedEvidenceSummary ?? null}
                vaultPending={vaultQuery.isPending}
              />
            }
          >
            <ForensicAnalyzerPanel
              key={caseId}
              caseId={caseId}
              caseReference={caseReference}
              savedReport={vault.forensicReport}
              savedEvidenceSummary={vault.savedEvidenceSummary ?? null}
              savedEvidenceRecords={vault.savedEvidenceRecords ?? []}
              reportHistory={vault.reportHistory ?? []}
              selectedReportId={selectedReportId ?? vault.selectedReportId ?? null}
              onSelectReport={(reportId) => setSelectedReportId(reportId)}
              onRecordJsonExport={async (meta) => {
                await recordReportExportInVault({
                  caseId,
                  format: "JSON",
                  reportId: meta.reportId,
                  sha256: meta.sha256,
                });
                await refreshCaseAndVault();
              }}
              legacyReportNeedsReview={vault.legacyForensicReport}
              role={ext.role}
              language={ext.preferences.language}
              timezone={ext.preferences.timezone}
              relationalWritesAvailable={true}
              onSaveReport={handleSaveForensicReport}
              onSelectedLocalFile={setLastLocalFile}
              onSessionAnalysisChange={setSessionAnalysis}
            />
          </Suspense>
        </TabsContent>

        <TabsContent value="retention">
          <Suspense fallback={<TabSkeleton />}>
            <RetentionControlsPanel
              key={caseId}
              caseId={caseId}
              retention={vault.retention}
              role={ext.role}
              language={ext.preferences.language}
              timezone={ext.preferences.timezone}
              lastAnalyzedFile={lastLocalFile}
              relationalWritesAvailable={true}
              onUpdatePolicy={handleUpdateRetention}
              onRetainFile={handleRetainFile}
              onPurgeMedia={handlePurgeMedia}
            />
          </Suspense>
        </TabsContent>

        <TabsContent value="review">
          <Suspense fallback={<TabSkeleton />}>
            <ReviewDecisionPanel
              key={caseId}
              decisions={vault.decisions}
              role={ext.role}
              language={ext.preferences.language}
              timezone={ext.preferences.timezone}
              relationalWritesAvailable={true}
              onSubmitDecision={handleSubmitReview}
            />
          </Suspense>
        </TabsContent>

        <TabsContent value="audit">
          <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
            <div className="space-y-6">
              <section aria-labelledby="activity-heading">
                <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4">
                  <div>
                    <p className="font-mono text-[10px] uppercase text-muted-foreground">
                      {text("Case & Vault Activity")}
                    </p>
                    <h2 id="activity-heading" className="mt-1 text-lg font-semibold">
                      {text("Case & Vault Activity")}
                    </h2>
                  </div>
                  <div className="w-fit">
                    <p className="sr-only">{text("Case status")}</p>
                    <CaseStatusBadge status={data.record.status} language={language} />
                  </div>
                </div>

                {/* Vault audit entries */}
                {vault.auditTrail.length > 0 && (
                  <div className="mt-4">
                    <p className="font-mono text-[10px] uppercase text-chart-1">
                      {language === "es"
                        ? "Registro de auditoría de flujos · Solo anexión"
                        : "Workflow & Vault Audit Log · Append-Only"}
                    </p>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {language === "es"
                        ? "Eventos relacionales inmutables registrados por PostgreSQL y los flujos autorizados del servidor."
                        : "Immutable relational events recorded by PostgreSQL triggers and authorized server workflows."}
                    </p>
                    <ol className="mt-2 divide-y divide-border rounded-lg border border-border bg-card px-4">
                      {vault.auditTrail.map((entry) => {
                        const actorRole = parseUserRole(entry.actorRole);
                        const actorRoleLabel =
                          entry.actorRole === "SYSTEM"
                            ? text("System")
                            : actorRole
                              ? getLocalizedRoleMeta(actorRole, language).label
                              : text("Unknown role (unverified)");
                        return (
                          <li key={entry.id} className="flex gap-3.5 py-3.5">
                            <Activity
                              className="mt-0.5 size-4 shrink-0 text-primary"
                              aria-hidden="true"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-sm font-medium">{entry.summary}</p>
                                <time
                                  className="font-mono text-[10px] uppercase text-muted-foreground"
                                  dateTime={entry.createdAt}
                                >
                                  {fmt(entry.createdAt)}
                                </time>
                              </div>
                              <p className="mt-1 font-mono text-[10px] uppercase text-muted-foreground">
                                {entry.action} · {entry.actorName} ({actorRoleLabel})
                              </p>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                )}

                {/* Postgres trigger audit entries */}
                <div className="mt-6">
                  <p className="font-mono text-[10px] uppercase text-muted-foreground">
                    {text("Database Record Triggers")}
                  </p>
                  {data.activity.length > 0 ? (
                    <ol className="divide-y divide-border">
                      {data.activity.map((event) => (
                        <ActivityItem
                          key={event.id}
                          event={event}
                          formatDateFn={fmt}
                          language={language}
                        />
                      ))}
                    </ol>
                  ) : (
                    <p className="py-10 text-sm text-muted-foreground">
                      {text("No database activity has been recorded.")}
                    </p>
                  )}
                </div>
              </section>
            </div>

            <aside className="space-y-6">
              <div className="rounded-md border border-border bg-card p-5">
                <div className="flex items-center gap-2 text-primary">
                  <FileText className="size-4" aria-hidden="true" />
                  <h2 className="text-sm font-semibold text-foreground">
                    {text("Record details")}
                  </h2>
                </div>
                <dl className="mt-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <CalendarDays
                      className="mt-0.5 size-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div>
                      <dt className="font-mono text-[10px] uppercase text-muted-foreground">
                        {text("Created")}
                      </dt>
                      <dd className="mt-1 text-sm">{fmt(data.record.created_at)}</dd>
                    </div>
                  </div>
                  <div className="flex items-start gap-3">
                    <Clock3 className="mt-0.5 size-4 text-muted-foreground" aria-hidden="true" />
                    <div>
                      <dt className="font-mono text-[10px] uppercase text-muted-foreground">
                        {text("Last updated")}
                      </dt>
                      <dd className="mt-1 text-sm">{fmt(data.record.updated_at)}</dd>
                    </div>
                  </div>
                  <div className="flex items-start gap-3">
                    <HardDrive className="mt-0.5 size-4 text-muted-foreground" aria-hidden="true" />
                    <div>
                      <dt className="font-mono text-[10px] uppercase text-muted-foreground">
                        {text("Retention policy")}
                      </dt>
                      <dd className="mt-1 text-sm">
                        {getLocalizedRetentionPolicyLabel(vault.retention.policy, language)}
                      </dd>
                    </div>
                  </div>
                  <div className="flex items-start gap-3">
                    <History className="mt-0.5 size-4 text-muted-foreground" aria-hidden="true" />
                    <div>
                      <dt className="font-mono text-[10px] uppercase text-muted-foreground">
                        {language === "es" ? "Eventos cargados" : "Loaded event entries"}
                      </dt>
                      <dd className="mt-1 text-sm tabular-nums">
                        {data.activity.length + vault.auditTrail.length}
                      </dd>
                    </div>
                  </div>
                </dl>
              </div>
              <div className="flex items-start gap-3 border-l-2 border-primary/70 pl-4">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                <p className="text-xs leading-5 text-muted-foreground">
                  {language === "es"
                    ? "RLS de PostgreSQL y los disparadores de auditoría de solo anexión protegen el aislamiento por propietario y la inmutabilidad."
                    : "PostgreSQL RLS and append-only audit triggers enforce owner isolation and audit immutability."}
                </p>
              </div>
            </aside>
          </div>
        </TabsContent>
        <TabsContent value="challenge">
          <Suspense fallback={<TabSkeleton />}>
            <ChallengeCapturePanel
              language={language}
              caseId={caseId}
              sessionId={currentUser.id}
              onChallengeCaptured={async (meta) => {
                const { pgRecordChallengeMetadataServerFn } =
                  await import("@/lib/postgres-workflows");
                await pgRecordChallengeMetadataServerFn({
                  data: {
                    caseId,
                    challengeId: meta.challengeId,
                    nonce: meta.nonce,
                    prompt: meta.prompt,
                    createdAt: meta.createdAt,
                    expiresAt: meta.expiresAt,
                    recordedAt: meta.recordedAt,
                    requestedDurationSec: meta.requestedDurationSec,
                    recordedDurationSec: meta.recordedDurationSec,
                    mediaMimeType: meta.mediaMimeType,
                    mediaBytes: meta.mediaBytes,
                    sha256: meta.sha256,
                    promptKind: meta.promptKind,
                    actionVerificationStatus: meta.actionVerificationStatus,
                    actionAssessmentReason: meta.actionAssessmentReason,
                    actionAssessmentMethodVersion: meta.actionAssessmentSummary.methodVersion,
                    validSingleFaceSamples: meta.actionAssessmentSummary.validSingleFaceSamples,
                    totalSamples: meta.actionAssessmentSummary.totalSamples,
                  },
                });
                await refreshCaseAndVault();
              }}
            />
          </Suspense>
        </TabsContent>
      </Tabs>

      {/* Edit Case Modal */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent
          className="sm:max-w-[560px]"
          onCloseAutoFocus={(event) => {
            if (editTriggerRef.current?.isConnected) {
              event.preventDefault();
              editTriggerRef.current.focus();
            }
          }}
        >
          <DialogHeader>
            <p className="font-mono text-[10px] uppercase text-primary">{text("Case details")}</p>
            <DialogTitle>{text("Edit case file")}</DialogTitle>
            <DialogDescription>
              {text("Changes are added to the case activity history.")}
            </DialogDescription>
          </DialogHeader>
          <form
            key={String(editOpen)}
            className="space-y-4"
            onSubmit={(event) => void handleUpdate(event)}
          >
            <div className="space-y-2">
              <Label htmlFor="edit-case-title">{text("Case title")}</Label>
              <Input
                id="edit-case-title"
                name="title"
                maxLength={160}
                required
                defaultValue={data.record.title}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-case-summary">{text("Incident summary")}</Label>
              <Textarea
                id="edit-case-summary"
                name="source_context"
                maxLength={4000}
                rows={4}
                defaultValue={data.record.source_context}
              />
            </div>
            {error && (
              <p
                className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm"
                role="alert"
              >
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditOpen(false)}>
                {text("Cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {text("Save changes")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {pdfMounted && (
        <Suspense fallback={null}>
          <PdfReportDialog
            open={pdfOpen}
            onOpenChange={setPdfOpen}
            triggerRef={pdfTriggerRef}
            caseRecord={data.record}
            caseReference={caseReference}
            vault={vault}
            sessionReport={sessionAnalysis.report}
            sessionEvidenceBundle={sessionAnalysis.evidenceBundle}
            investigator={{
              name: profile.display_name,
              email: currentUser.email ?? "",
              role: ext.role,
              badgeId: ext.badgeId,
              organization: ext.organization,
              language: ext.preferences.language,
              timezone: ext.preferences.timezone,
            }}
            onBeforeExport={async () => {
              const activeRep = sessionAnalysis.report ?? vault.forensicReport;
              await recordReportExportInVault({
                caseId,
                format: "PDF",
                reportId: activeRep?.reportId,
                sha256: activeRep?.sha256,
              });
              await refreshCaseAndVault();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function ActivityItem({
  event,
  formatDateFn,
  language,
}: {
  event: CaseActivityRecord;
  formatDateFn: (iso: string) => string;
  language: SupportedLanguage;
}) {
  const text = (key: WorkspaceCopyKey, values?: Record<string, string | number>) =>
    workspaceText(language, key, values);
  const details = event.details;
  const originalEventType =
    typeof details["original_event_type"] === "string"
      ? details["original_event_type"]
      : event.event_type;
  let description =
    typeof details["summary"] === "string" && details["summary"].trim()
      ? details["summary"]
      : text("Case record updated.");
  if (event.event_type === "case.created" && typeof details["summary"] !== "string") {
    description = text("Case record created.");
  } else if (typeof details["summary"] !== "string") {
    const changes: string[] = [];
    if (details["title_changed"] === true) changes.push(text("Title changed"));
    if (details["source_context_changed"] === true) {
      changes.push(text("Incident summary changed"));
    }
    if (details["status_from"] !== details["status_to"]) {
      const status = CASE_STATUSES.find((candidate) => candidate === details["status_to"]);
      if (status) {
        changes.push(
          text("Status set to {status}", {
            status: getLocalizedCaseStatusLabel(status, language),
          }),
        );
      }
    }
    if (changes.length > 0) description = changes.join(" · ");
  }

  return (
    <li className="flex gap-4 py-4">
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-chart-1" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className="text-sm font-medium">{description}</p>
          <time
            className="font-mono text-[10px] uppercase text-muted-foreground"
            dateTime={event.created_at}
          >
            {formatDateFn(event.created_at)}
          </time>
        </div>
        <p className="mt-1 font-mono text-[10px] uppercase text-muted-foreground">
          {originalEventType} · {event.actor_id ? text("You") : text("System")}
        </p>
      </div>
    </li>
  );
}
