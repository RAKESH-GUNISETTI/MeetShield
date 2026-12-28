import { Suspense, lazy, useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  Activity,
  Cpu,
  FileVideo2,
  LoaderCircle,
  Play,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Waves,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CaseAnalysisResultsSummary } from "@/components/CaseAnalysisResultsSummary";
import { StageLoader } from "@/components/StageLoader";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";

const loadEvidenceReviewPanel = () =>
  import("@/components/EvidenceReviewPanel").then((m) => ({ default: m.EvidenceReviewPanel }));
const loadLiveScreeningPanel = () =>
  import("@/components/LiveScreeningPanel").then((m) => ({ default: m.LiveScreeningPanel }));

const EvidenceReviewPanel = lazy(loadEvidenceReviewPanel);
const LiveScreeningPanel = lazy(loadLiveScreeningPanel);
import type { LiveCompletedAnalysis } from "@/lib/forensic/live-streaming";
import {
  runBrowserForensicAnalysis,
  type ForensicAnalysisReport,
  type ForensicProgressStage,
} from "@/lib/forensic-engine";
import type { EvidenceBundle } from "@/lib/forensic/evidence-schema";
import type { RppgAcquisitionResult } from "@/lib/forensic/rppg-observation";
import type { RppgProcessingResult } from "@/lib/forensic/rppg-processing";
import type { FaceSamplingResult } from "@/lib/forensic/face-observation";
import type {
  SavedEvidenceMetadataRecord,
  SavedEvidenceSummary,
  SavedReportHistoryItem,
} from "@/lib/vault-storage";
import { formatNumber, formatTimestamp, type SupportedLanguage } from "@/lib/preferences";
import { hasPermission, type UserRole } from "@/lib/rbac";
const WORKFLOW_PERSISTENCE_BLOCKED_MESSAGE =
  "Relational workflow writes are currently disabled." as const;
import { workspaceText, type WorkspaceCopyKey } from "@/lib/workspace-copy";

const STAGE_LABEL_KEYS: Record<ForensicProgressStage, WorkspaceCopyKey> = {
  INSPECTING_FILE: "Checking file size, type, and signature...",
  CHECKING_MEDIA_LIMITS: "Checking media duration and resolution...",
  DECODING_MEDIA: "Sampling media locally in this browser...",
  QUALITY_ASSESSMENT: "Assessing technical signal quality...",
  FACE_QUALITY_ASSESSMENT: "Assessing local face-sampling coverage...",
  RPPG_ACQUISITION: "Acquiring experimental facial RGB observations...",
  RPPG_PROCESSING: "Processing the experimental optical signal...",
  EVIDENCE_MAPPING: "Mapping samples to media timestamps...",
  FINALIZING: "Finalizing an inconclusive, explainable report...",
};

const STAGE_ORDER: readonly ForensicProgressStage[] = [
  "INSPECTING_FILE",
  "CHECKING_MEDIA_LIMITS",
  "DECODING_MEDIA",
  "QUALITY_ASSESSMENT",
  "FACE_QUALITY_ASSESSMENT",
  "EVIDENCE_MAPPING",
  "RPPG_ACQUISITION",
  "RPPG_PROCESSING",
  "FINALIZING",
];

export function ForensicAnalyzerPanel({
  caseId,
  caseReference,
  savedReport,
  savedEvidenceSummary = null,
  savedEvidenceRecords = [],
  reportHistory = [],
  selectedReportId = null,
  onSelectReport,
  onRecordJsonExport,
  legacyReportNeedsReview,
  role,
  language,
  timezone,
  relationalWritesAvailable = true,
  onSaveReport,
  onSelectedLocalFile,
  onSessionAnalysisChange,
}: {
  caseId?: string | undefined;
  caseReference?: string | undefined;
  savedReport: ForensicAnalysisReport | null;
  savedEvidenceSummary?: SavedEvidenceSummary | null;
  savedEvidenceRecords?: SavedEvidenceMetadataRecord[] | undefined;
  reportHistory?: SavedReportHistoryItem[] | undefined;
  selectedReportId?: string | null | undefined;
  onSelectReport?: ((reportId: string) => void) | undefined;
  onRecordJsonExport?:
    | ((params: { reportId?: string | undefined; sha256?: string | undefined }) => Promise<void>)
    | undefined;
  legacyReportNeedsReview: boolean;
  role: UserRole;
  language: SupportedLanguage;
  timezone: string;
  relationalWritesAvailable?: boolean;
  onSaveReport: (report: ForensicAnalysisReport) => Promise<void>;
  onSelectedLocalFile?: (file: File | null) => void;
  onSessionAnalysisChange?: (session: {
    report: ForensicAnalysisReport | null;
    evidenceBundle: EvidenceBundle | null;
    faceSampling: FaceSamplingResult | null;
    rppgAcquisition: RppgAcquisitionResult | null;
    rppgProcessing: RppgProcessingResult | null;
  }) => void;
}) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [captureMode, setCaptureMode] = useState<"UPLOAD" | "LIVE">("UPLOAD");
  const [activeReport, setActiveReport] = useState<ForensicAnalysisReport | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reportSaveState, setReportSaveState] = useState<"idle" | "saving" | "saved" | "error">(
    "idle",
  );
  const [stage, setStage] = useState<ForensicProgressStage>("INSPECTING_FILE");
  const [progress, setProgress] = useState(0);
  const [displayStage, setDisplayStage] = useState<ForensicProgressStage>("INSPECTING_FILE");
  const [displayProgress, setDisplayProgress] = useState(0);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState(false);
  const [faceSampling, setFaceSampling] = useState<FaceSamplingResult | null>(null);
  const [faceEvidenceBundle, setFaceEvidenceBundle] = useState<EvidenceBundle | null>(null);
  const [rppgAcquisition, setRppgAcquisition] = useState<RppgAcquisitionResult | null>(null);
  const [rppgProcessing, setRppgProcessing] = useState<RppgProcessingResult | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const text = (key: WorkspaceCopyKey, values?: Record<string, string | number>) =>
    workspaceText(language, key, values);

  const displayReport = activeReport ?? (selectedFile ? null : savedReport);
  const canAnalyze = hasPermission(role, "analysis:run");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      const controller = abortControllerRef.current;
      abortControllerRef.current = null;
      controller?.abort();
    };
  }, []);

  useEffect(() => {
    if (!selectedFile) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [selectedFile]);

  useEffect(() => {
    const video = previewVideoRef.current;
    if (!video) return;
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [previewUrl]);

  // Visual-only pacing so fast internal transitions still render smoothly
  // without ever slowing down or delaying the underlying forensic engine.
  useEffect(() => {
    if (!running) {
      setDisplayProgress(0);
      setDisplayStage("INSPECTING_FILE");
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setDisplayProgress(progress);
      setDisplayStage(stage);
      return;
    }

    const timer = window.setInterval(() => {
      setDisplayProgress((current) => {
        if (current >= progress) return current;
        const gap = progress - current;
        const step = gap > 20 ? 1.5 : 1;
        return Math.min(progress, Number((current + step).toFixed(1)));
      });
    }, 45);

    return () => window.clearInterval(timer);
  }, [progress, running, stage]);

  useEffect(() => {
    if (!running) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setDisplayStage(stage);
      return;
    }
    const currentIndex = STAGE_ORDER.indexOf(displayStage);
    const targetIndex = STAGE_ORDER.indexOf(stage);
    if (targetIndex <= currentIndex) return;
    const timer = window.setTimeout(() => {
      const nextStage = STAGE_ORDER[Math.min(currentIndex + 1, targetIndex)];
      if (nextStage) setDisplayStage(nextStage);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [displayStage, running, stage]);

  async function executeScan(file: File) {
    if (!canAnalyze) {
      toast.error(text("Your role does not allow running forensic analysis."));
      return;
    }
    abortControllerRef.current?.abort();
    const runId = ++runIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const isCurrentRun = () =>
      mountedRef.current && runIdRef.current === runId && !controller.signal.aborted;

    setError("");
    setPreviewError(false);
    setSelectedFile(file);
    setActiveReport(null);
    setReportSaveState("idle");
    setFaceSampling(null);
    setFaceEvidenceBundle(null);
    setRppgAcquisition(null);
    setRppgProcessing(null);
    onSelectedLocalFile?.(file);
    onSessionAnalysisChange?.({
      report: null,
      evidenceBundle: null,
      faceSampling: null,
      rppgAcquisition: null,
      rppgProcessing: null,
    });
    setRunning(true);
    setStage("INSPECTING_FILE");
    setDisplayStage("INSPECTING_FILE");
    setProgress(5);
    setDisplayProgress(5);
    void loadEvidenceReviewPanel();

    let latestFaceSampling: FaceSamplingResult | null = null;
    let latestEvidenceBundle: EvidenceBundle | null = null;
    let latestRppgAcquisition: RppgAcquisitionResult | null = null;
    let latestRppgProcessing: RppgProcessingResult | null = null;

    try {
      const result = await runBrowserForensicAnalysis(
        file,
        (nextStage, pct) => {
          if (!isCurrentRun()) return;
          setStage(nextStage);
          setProgress(pct);
        },
        controller.signal,
        (nextFaceSampling) => {
          if (!isCurrentRun()) return;
          latestFaceSampling = nextFaceSampling;
          setFaceSampling(nextFaceSampling);
        },
        (nextBundle) => {
          if (!isCurrentRun()) return;
          latestEvidenceBundle = nextBundle;
          setFaceEvidenceBundle(nextBundle);
        },
        (nextBundle) => {
          if (!isCurrentRun()) return;
          latestEvidenceBundle = nextBundle;
          setFaceEvidenceBundle(nextBundle);
        },
        (nextRppg) => {
          if (!isCurrentRun()) return;
          latestRppgAcquisition = nextRppg;
          setRppgAcquisition(nextRppg);
        },
        (nextProcessing) => {
          if (!isCurrentRun()) return;
          latestRppgProcessing = nextProcessing;
          setRppgProcessing(nextProcessing);
        },
      );
      if (!isCurrentRun()) return;
      setActiveReport(result);
      onSessionAnalysisChange?.({
        report: result,
        evidenceBundle: latestEvidenceBundle,
        faceSampling: latestFaceSampling,
        rppgAcquisition: latestRppgAcquisition,
        rppgProcessing: latestRppgProcessing,
      });
      toast.success(text("Browser-local sampling complete. The outcome remains inconclusive."));
    } catch (err) {
      if ((err instanceof Error && err.name === "AbortError") || controller.signal.aborted) {
        return;
      }
      if (!mountedRef.current || runIdRef.current !== runId) return;
      const msg = err instanceof Error ? err.message : text("Forensic scan could not complete.");
      setActiveReport(null);
      setFaceSampling(null);
      setFaceEvidenceBundle(null);
      setRppgAcquisition(null);
      setRppgProcessing(null);
      onSessionAnalysisChange?.({
        report: null,
        evidenceBundle: null,
        faceSampling: null,
        rppgAcquisition: null,
        rppgProcessing: null,
      });
      setError(msg);
      const toastSummary =
        msg.length > 140 ? `${msg.slice(0, 120).trimEnd()}… See details below.` : msg;
      toast.error(toastSummary);
    } finally {
      if (mountedRef.current && runIdRef.current === runId) {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setRunning(false);
        if (controller.signal.aborted) {
          setProgress(0);
        }
      }
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void executeScan(file);
  }

  function releasePreviewFile() {
    setSelectedFile(null);
    onSelectedLocalFile?.(null);
    toast.info(
      text("Released local preview file and temporary object URL; session results remain."),
    );
  }

  function clearSelection() {
    runIdRef.current += 1;
    const controller = abortControllerRef.current;
    abortControllerRef.current = null;
    controller?.abort();
    setRunning(false);
    setSelectedFile(null);
    setActiveReport(null);
    setReportSaveState("idle");
    setFaceSampling(null);
    setFaceEvidenceBundle(null);
    setRppgAcquisition(null);
    setRppgProcessing(null);
    setProgress(0);
    setError("");
    setPreviewError(false);
    onSelectedLocalFile?.(null);
    onSessionAnalysisChange?.({
      report: null,
      evidenceBundle: null,
      faceSampling: null,
      rppgAcquisition: null,
      rppgProcessing: null,
    });
  }

  async function handleSaveToCase() {
    if (!displayReport) return;
    if (!relationalWritesAvailable) {
      toast.error(WORKFLOW_PERSISTENCE_BLOCKED_MESSAGE);
      return;
    }
    setSaving(true);
    setReportSaveState("saving");
    try {
      await onSaveReport(displayReport);
      setReportSaveState("saved");
      toast.success(text("Forensic report saved to case vault (raw media kept on-device)."));
    } catch (err) {
      setReportSaveState("error");
      toast.error(err instanceof Error ? err.message : text("Could not save forensic report."));
    } finally {
      setSaving(false);
    }
  }

  function handleLiveCompleted(result: LiveCompletedAnalysis) {
    runIdRef.current += 1;
    const controller = abortControllerRef.current;
    abortControllerRef.current = null;
    controller?.abort();
    setRunning(false);
    setSelectedFile(null);
    onSelectedLocalFile?.(null);
    setActiveReport(result.report);
    setReportSaveState("idle");
    setFaceSampling(result.faceSampling);
    setFaceEvidenceBundle(result.evidenceBundle);
    setRppgAcquisition(null);
    setRppgProcessing(null);
    setProgress(100);
    setError("");
    onSessionAnalysisChange?.({
      report: result.report,
      evidenceBundle: result.evidenceBundle,
      faceSampling: result.faceSampling,
      rppgAcquisition: null,
      rppgProcessing: null,
    });
    toast.success(text("Browser-local sampling complete. The outcome remains inconclusive."));
  }

  return (
    <div className="space-y-6">
      {/* Input Mode Switcher: Uploaded local media vs Live browser capture */}
      <div
        className="inline-flex rounded-lg border border-border bg-muted/30 p-1"
        role="group"
        aria-label={text("Forensic Analysis")}
      >
        <Button
          type="button"
          size="sm"
          variant={captureMode === "UPLOAD" ? "default" : "ghost"}
          onClick={() => setCaptureMode("UPLOAD")}
          disabled={running}
        >
          <Upload className="size-3.5" aria-hidden="true" />
          {text("Uploaded media")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={captureMode === "LIVE" ? "default" : "ghost"}
          onMouseEnter={() => void loadLiveScreeningPanel()}
          onFocus={() => void loadLiveScreeningPanel()}
          onClick={() => setCaptureMode("LIVE")}
          disabled={running}
        >
          <Activity className="size-3.5" aria-hidden="true" />
          {text("Live capture")}
        </Button>
      </div>

      {captureMode === "LIVE" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full rounded-xl" aria-busy="true" />}>
          <LiveScreeningPanel
            language={language}
            canAnalyze={canAnalyze}
            onCompletedLiveAnalysis={handleLiveCompleted}
            onResetSession={clearSelection}
          />
        </Suspense>
      ) : (
        /* Ingestion & Trigger Card */
        <div className="rounded-xl border border-border bg-card p-5 sm:p-6">
          <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
            <div>
              <div className="flex items-center gap-2">
                <Cpu className="size-4 text-primary" aria-hidden="true" />
                <h2 className="text-base font-semibold">{text("On-Device Signal Sampler")}</h2>
                <Badge variant="outline" className="font-mono text-[10px] uppercase">
                  {text("Browser-local media")}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {text(
                  "Raw media is processed locally by this workflow and is not uploaded. Structural checks are not malware scanning; results are exploratory and always inconclusive.",
                )}
              </p>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90">
                <Upload className="size-4" aria-hidden="true" />
                <span>{text("Analyze local media")}</span>
                <input
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime,audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/ogg,.mp4,.mov,.webm,.wav,.mp3,.ogg"
                  className="sr-only"
                  disabled={running || !canAnalyze}
                  onChange={handleFileChange}
                />
              </label>
            </div>
          </div>

          {!running && (selectedFile || activeReport) && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs">
              <span className="flex min-w-0 items-center gap-2 break-all font-medium">
                <FileVideo2 className="size-4 shrink-0 text-primary" aria-hidden="true" />
                {selectedFile
                  ? `${selectedFile.name} (${formatNumber(selectedFile.size / 1024, language, {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1,
                    })} KB)`
                  : text(
                      "Temporary media preview released · session report preserved in browser memory",
                    )}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {selectedFile && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void executeScan(selectedFile)}
                  >
                    <Play className="size-3.5" aria-hidden="true" /> {text("Re-run scan")}
                  </Button>
                )}
                {selectedFile && activeReport && (
                  <Button type="button" variant="outline" size="sm" onClick={releasePreviewFile}>
                    {text("Release preview file")}
                  </Button>
                )}
                <Button type="button" variant="outline" size="sm" onClick={clearSelection}>
                  {text("Clear local media")}
                </Button>
              </div>
            </div>
          )}

          {previewUrl && !error && !previewError && (
            <div className="mt-4 overflow-hidden rounded-lg border border-border bg-black">
              <video
                ref={previewVideoRef}
                src={previewUrl}
                controls
                muted
                playsInline
                preload="metadata"
                onError={() => setPreviewError(true)}
                className="mx-auto max-h-[28rem] w-full"
                aria-label={text("Local media preview")}
              />
              <p className="px-3 py-2 text-[11px] text-white/80">
                {text(
                  "Local preview only. Closing or clearing this selection releases its temporary object URL.",
                )}
              </p>
            </div>
          )}
          {previewUrl && previewError && !error && (
            <div
              className="mt-4 rounded-lg border border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground"
              role="status"
            >
              {language === "es"
                ? "La vista previa local no está disponible para este formato o códec en este navegador."
                : "Local preview unavailable for this file format or codec in this browser."}
            </div>
          )}

          {running && (
            <div className="mt-5 space-y-3 rounded-xl border border-primary/25 bg-card p-3 sm:p-4">
              <StageLoader
                stage={displayStage}
                labelOverride={text(STAGE_LABEL_KEYS[displayStage])}
              />
              <div className="flex items-center justify-between gap-3 px-1 text-xs">
                <span className="font-medium text-muted-foreground">
                  {language === "es" ? "Análisis local en navegador" : "Browser-local analysis"}
                </span>
                <span className="font-mono text-primary tabular-nums">
                  {Math.round(displayProgress)}%
                </span>
              </div>
              <Progress
                value={Math.round(displayProgress)}
                aria-label={text("Forensic analysis progress")}
              />
              <div className="flex justify-end">
                <Button type="button" size="sm" variant="outline" onClick={clearSelection}>
                  {text("Cancel analysis")}
                </Button>
              </div>
            </div>
          )}

          {error && (
            <div
              className="mt-4 flex items-start gap-2.5 rounded-lg border border-destructive/35 bg-destructive/10 p-3.5 text-xs text-foreground"
              role="alert"
            >
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </div>
      )}

      {/* Results View */}
      {displayReport ? (
        <div className="space-y-6">
          <div className="flex flex-col justify-between gap-4 rounded-xl border border-border bg-card p-6 lg:flex-row lg:items-center">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="break-all font-mono text-xs text-muted-foreground">
                  {displayReport.reportId}
                </span>
                <Badge variant="outline" className="max-w-full whitespace-normal text-left">
                  {text("Structural check: {status} · not malware-scanned", {
                    status: displayReport.scanResult.status,
                  })}
                </Badge>
                <Badge variant="secondary">{displayReport.interpretation.outcome}</Badge>
                {activeReport ? (
                  <Badge
                    variant="outline"
                    className={
                      !relationalWritesAvailable
                        ? "border-chart-2/40 text-chart-2"
                        : reportSaveState === "saved"
                          ? "border-chart-1/40 text-chart-1"
                          : reportSaveState === "error"
                            ? "border-destructive/40 text-destructive"
                            : "text-muted-foreground"
                    }
                  >
                    {!relationalWritesAvailable
                      ? "Browser memory only (read-only)"
                      : reportSaveState === "saved"
                        ? "Saved to PostgreSQL (metadata only)"
                        : reportSaveState === "saving"
                          ? "Saving to PostgreSQL…"
                          : reportSaveState === "error"
                            ? "Save failed — retry"
                            : "Browser memory (unsaved)"}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="border-chart-1/40 text-chart-1">
                    {relationalWritesAvailable
                      ? "Loaded from PostgreSQL (metadata only)"
                      : "Saved report"}
                  </Badge>
                )}
              </div>
              <h3 className="text-2xl font-semibold">{text("Exploratory measurements only")}</h3>
              <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
                {text(
                  "These browser-derived values are not validated forensic findings and must not be used to infer authenticity, identity, or physiological state. Human expert review and validated tools are required.",
                )}
              </p>
              <p className="break-all font-mono text-[11px] text-muted-foreground">
                SHA-256: {displayReport.sha256} · Analyzed{" "}
                {formatTimestamp(displayReport.analyzedAt, { language, timezone })}
              </p>
              {!activeReport && savedEvidenceSummary && savedEvidenceSummary.totalRecords > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Persisted evidence metadata ({savedEvidenceSummary.schemaVersion}):{" "}
                  {savedEvidenceSummary.totalRecords} records ({savedEvidenceSummary.availableCount}{" "}
                  available, {savedEvidenceSummary.insufficientQualityCount} insufficient quality,{" "}
                  {savedEvidenceSummary.inconclusiveCount} inconclusive,{" "}
                  {savedEvidenceSummary.unavailableCount} unavailable) ·{" "}
                  {savedEvidenceSummary.ruleTracesCount} rule trace(s). Raw media and decoded
                  buffers remain browser-local only.
                </p>
              )}
            </div>

            {activeReport && (
              <Button
                type="button"
                disabled={saving || !relationalWritesAvailable}
                onClick={() => void handleSaveToCase()}
                className="shrink-0"
              >
                {saving ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <ShieldCheck aria-hidden="true" />
                )}
                {text("Save report to case")}
              </Button>
            )}
          </div>
          {!relationalWritesAvailable && activeReport && (
            <p
              className="rounded-md border border-chart-2/35 bg-chart-2/10 p-3 text-xs leading-5 text-foreground"
              role="status"
            >
              {WORKFLOW_PERSISTENCE_BLOCKED_MESSAGE}{" "}
              {text(
                "Raw media previews and decoded frame/audio buffers stay browser-local and are released on clear, case switch, or unload; this completed report and evidence bundle exist in browser session memory only until downloaded as PDF or JSON (no retention duration or remote deletion schedule applies).",
              )}
            </p>
          )}

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-xl border border-border bg-card p-5">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {text("Average video luminance")}
              </p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
                {displayReport.measurements.averageLuminance}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {text("Mean sampled pixel luminance (0–255).")}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-card p-5">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {text("Average frame edge difference")}
              </p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
                {displayReport.measurements.averageFrameEdgeDifference}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {text("Mean sampled neighboring-pixel luminance difference.")}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-card p-5">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {text("Normalized-window activity correlation")}
              </p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
                {displayReport.measurements.activityCorrelation ?? "N/A"}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {text(
                  "Pearson correlation by normalized window index only. Source timestamps and track offsets are not aligned; this is not an AV-sync test.",
                )}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-card p-5">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {text("Sampled audio RMS range")}
              </p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
                {displayReport.measurements.sampledAudioDynamicRangeDb === null
                  ? "N/A"
                  : displayReport.measurements.sampledAudioDynamicRangeDb === 0 &&
                      displayReport.quality.audio.silentWindowFraction === 1
                    ? "0 dB (silent)"
                    : `${displayReport.measurements.sampledAudioDynamicRangeDb} dB`}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {displayReport.measurements.sampledAudioDynamicRangeDb === 0 &&
                displayReport.quality.audio.silentWindowFraction === 1
                  ? language === "es"
                    ? "Todas las ventanas muestreadas estuvieron en silencio / amplitud constante."
                    : "All sampled audio windows were near zero (pure silence / constant amplitude)."
                  : text(
                      "Approximate max-to-min RMS ratio where audio decoding was available; not SNR.",
                    )}
              </p>
            </div>
          </div>

          <section
            className="rounded-xl border border-border bg-card p-5 sm:p-6"
            aria-labelledby="quality-heading"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="quality-heading" className="text-sm font-semibold">
                {text("Technical quality gates")}
              </h3>
              <Badge variant={displayReport.quality.status === "LIMITED" ? "outline" : "secondary"}>
                {displayReport.quality.status.replaceAll("_", " ")}
              </Badge>
            </div>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {text(
                "Quality warnings describe input suitability only. Missing or weak signals are not evidence of manipulation. Native frame rate and source-clock alignment are unavailable; face sampling geometry and coverage are reported separately when available. Rule set: {rules}.",
                { rules: displayReport.quality.rulesVersion },
              )}
            </p>
            <ul className="mt-3 space-y-2">
              {displayReport.quality.findings.map((finding) => (
                <li key={finding.code} className="flex items-start gap-2 text-xs">
                  <span
                    className={
                      finding.severity === "WARNING"
                        ? "mt-0.5 size-2 shrink-0 rounded-full bg-chart-2"
                        : "mt-0.5 size-2 shrink-0 rounded-full bg-primary"
                    }
                    aria-hidden="true"
                  />
                  <span>{finding.message}</span>
                </li>
              ))}
            </ul>
            <div className="mt-4 grid gap-2 border-t border-border pt-3 text-xs text-muted-foreground sm:grid-cols-2">
              <p>{text("AV synchronization: unavailable (not measured)")}</p>
              <p>
                {text(
                  "No validated physiological rPPG estimate is available; experimental optical evidence may be reported separately.",
                )}
              </p>
              <p>
                {text("Video brightness screen:")}{" "}
                {displayReport.quality.video.brightness.toLowerCase().replaceAll("_", " ")}
              </p>
              <p>
                {text("Mean sampled frame-to-frame pixel change:")}{" "}
                {displayReport.quality.video.averageSampledMotion === null
                  ? "unavailable"
                  : text("{percent}% normalized pixel change", {
                      percent: (displayReport.quality.video.averageSampledMotion * 100).toFixed(2),
                    })}
              </p>
              <p>
                {text("Audio decoded: {status}", {
                  status: displayReport.mediaSpecs.hasAudio
                    ? text("available")
                    : text("unavailable"),
                })}
              </p>
              <p>
                {text("Audio duration:")}{" "}
                {displayReport.quality.audio.durationSec === null
                  ? "unavailable"
                  : text("{seconds}s", {
                      seconds: displayReport.quality.audio.durationSec.toFixed(2),
                    })}
              </p>
              <p>
                {text("Audio clipping sample fraction:")}{" "}
                {displayReport.quality.audio.clippingSampleFraction === null
                  ? "unavailable"
                  : text("{percent}%", {
                      percent: (displayReport.quality.audio.clippingSampleFraction * 100).toFixed(
                        2,
                      ),
                    })}
              </p>
              <p>
                {text("Silent-window fraction:")}{" "}
                {displayReport.quality.audio.silentWindowFraction === null
                  ? "unavailable"
                  : text("{percent}%", {
                      percent: (displayReport.quality.audio.silentWindowFraction * 100).toFixed(1),
                    })}
              </p>
            </div>
          </section>

          <CaseAnalysisResultsSummary
            report={displayReport}
            evidenceBundle={faceEvidenceBundle}
            savedEvidenceSummary={!activeReport ? savedEvidenceSummary : null}
            faceSampling={faceSampling}
            rppgAcquisition={rppgAcquisition}
            rppgProcessing={rppgProcessing}
            language={language}
          />

          {faceSampling && (
            <section
              className="rounded-xl border border-border bg-card p-5 sm:p-6"
              aria-labelledby="face-quality-heading"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="face-quality-heading" className="text-sm font-semibold">
                  {text("Browser face-sampling foundation")}
                </h3>
                <Badge variant="outline" className="font-mono text-[10px] uppercase">
                  {faceSampling.quality.status.replaceAll("_", " ")}
                </Badge>
              </div>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">
                {text(
                  "MediaPipe face geometry is technical sampling only. It does not identify a person or indicate authenticity or manipulation.",
                )}
              </p>
              <div className="mt-4 grid gap-2 border-t border-border pt-3 text-xs text-muted-foreground sm:grid-cols-2">
                <p>
                  {text("Processor:")}{" "}
                  {faceSampling.quality.processorStatus.toLowerCase().replaceAll("_", " ")}
                </p>
                <p>
                  {text("Successful samples:")}{" "}
                  {faceSampling.quality.successfulSampleFraction === null
                    ? "unavailable"
                    : `${(faceSampling.quality.successfulSampleFraction * 100).toFixed(1)}%`}
                </p>
                <p>
                  {text("Visible-face samples:")}{" "}
                  {faceSampling.quality.faceVisibleSampleFraction === null
                    ? "unavailable"
                    : `${(faceSampling.quality.faceVisibleSampleFraction * 100).toFixed(1)}%`}
                </p>
                <p>
                  {text("Landmark coverage:")}{" "}
                  {faceSampling.quality.landmarkAvailableSampleFraction === null
                    ? "unavailable"
                    : `${(faceSampling.quality.landmarkAvailableSampleFraction * 100).toFixed(1)}%`}
                </p>
                <p>
                  {text("Timestamp gaps: {count}", {
                    count: faceSampling.quality.timestampGapCount,
                  })}
                </p>
                <p>
                  {text("Missing observations: {count}", {
                    count: faceSampling.quality.missingObservationCount,
                  })}
                </p>
              </div>
              {faceEvidenceBundle && (
                <div className="mt-4 space-y-2 border-t border-border pt-3 text-xs text-muted-foreground">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[10px] uppercase text-foreground">
                      Evidence contract ({faceEvidenceBundle.schemaVersion})
                    </span>
                    <Badge variant="outline" className="font-mono text-[10px] uppercase">
                      Rule trace: {faceEvidenceBundle.ruleTraces[0]?.outcome ?? "NONE"}
                    </Badge>
                  </div>
                  <p>
                    Records: {faceEvidenceBundle.evidence.length} total (
                    {faceEvidenceBundle.evidence.filter((e) => e.status === "AVAILABLE").length}{" "}
                    available,{" "}
                    {faceEvidenceBundle.evidence.filter((e) => e.status === "INCONCLUSIVE").length}{" "}
                    inconclusive,{" "}
                    {
                      faceEvidenceBundle.evidence.filter((e) => e.status === "INSUFFICIENT_QUALITY")
                        .length
                    }{" "}
                    insufficient quality,{" "}
                    {faceEvidenceBundle.evidence.filter((e) => e.status === "UNAVAILABLE").length}{" "}
                    unavailable) · Model {faceSampling.modelVersion}
                  </p>
                  {faceEvidenceBundle.ruleTraces[0]?.abstentionReasons.length ? (
                    <p>
                      Abstention: {faceEvidenceBundle.ruleTraces[0].abstentionReasons.join(" ")}
                    </p>
                  ) : null}
                </div>
              )}
            </section>
          )}

          <div className="rounded-xl border border-border bg-card p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4">
              <div className="flex items-center gap-2">
                <Waves className="size-4 text-primary" aria-hidden="true" />
                <h3 className="text-sm font-semibold">
                  {text("Normalized-window activity comparison")}
                </h3>
              </div>
              <span className="font-mono text-[10px] uppercase text-muted-foreground">
                {displayReport.sampling.sampleCount} windows · {displayReport.mediaSpecs.width}x
                {displayReport.mediaSpecs.height}
              </span>
            </div>
            <p className="mb-3 text-xs leading-5 text-muted-foreground">
              {text(
                "Series share normalized window indices only. Audio times are decoded-buffer-relative; the original audio offset and alignment with video timestamps are unknown. This is not synchronization evidence.",
              )}
            </p>
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={displayReport.timeline}
                  margin={{ top: 8, right: 12, left: -8, bottom: 16 }}
                >
                  <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                  <XAxis
                    dataKey="sampleIndex"
                    tickFormatter={(v) => `W${v}`}
                    tick={{ fontSize: 11 }}
                    label={{
                      value: text("Window"),
                      position: "insideBottom",
                      offset: -8,
                      fontSize: 10,
                      fill: "var(--muted-foreground)",
                    }}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fontSize: 11 }}
                    label={{
                      value: "0–100",
                      angle: -90,
                      position: "insideLeft",
                      offset: 16,
                      fontSize: 10,
                      fill: "var(--muted-foreground)",
                    }}
                  />
                  <RechartsTooltip
                    contentStyle={{
                      backgroundColor: "var(--popover)",
                      borderColor: "var(--border)",
                      borderRadius: "8px",
                      fontSize: "12px",
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: "11px", paddingTop: "4px" }} />
                  <Area
                    type="monotone"
                    dataKey="audioEnergy"
                    name={text("Audio energy (buffer-relative; original offset unknown)")}
                    stroke="var(--chart-1)"
                    fill="var(--chart-1)"
                    fillOpacity={0.18}
                    strokeWidth={2}
                    connectNulls={false}
                  />
                  <Area
                    type="monotone"
                    dataKey="frameChange"
                    name={text("Video frame pixel difference")}
                    stroke="var(--chart-4)"
                    fill="var(--chart-4)"
                    fillOpacity={0.1}
                    strokeWidth={1.5}
                    connectNulls={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-card p-5 sm:p-6">
            <div className="flex items-center gap-2 border-b border-border pb-4">
              <Activity className="size-4 text-primary" aria-hidden="true" />
              <h3 className="text-sm font-semibold">
                {text("Sample timeline ({count} windows)", {
                  count: displayReport.timeline.length,
                })}
              </h3>
            </div>
            <ol className="divide-y divide-border">
              {displayReport.timeline.map((evt) => (
                <li key={evt.id} className="flex items-start gap-3.5 py-3.5">
                  <span
                    className="mt-1.5 size-2 shrink-0 rounded-full bg-primary"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium">
                        {previewVideoRef.current ? (
                          <button
                            type="button"
                            className="mr-2 font-mono text-xs text-primary underline-offset-2 hover:underline"
                            onClick={() => {
                              if (previewVideoRef.current) {
                                previewVideoRef.current.pause();
                                previewVideoRef.current.currentTime = evt.timestampSec;
                              }
                            }}
                            aria-label={text("Seek local media to {seconds} seconds", {
                              seconds: evt.timestampSec,
                            })}
                          >
                            @{evt.timestampSec}s
                          </button>
                        ) : (
                          <span className="mr-2 font-mono text-xs text-primary">
                            @{evt.timestampSec}s
                          </span>
                        )}
                        {evt.label}
                      </p>
                      <span className="font-mono text-[10px] uppercase text-muted-foreground">
                        {text("Audio {audio} · Pixel change {pixel}", {
                          audio: evt.audioEnergy === null ? "N/A" : `${evt.audioEnergy}/100`,
                          pixel: evt.frameChange === null ? "N/A" : `${evt.frameChange}/100`,
                        })}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {text("Video source time {video}s · audio bucket time {audio}", {
                        video: evt.timestampSec,
                        audio:
                          evt.audioTimestampSec === null
                            ? text("unavailable")
                            : `${evt.audioTimestampSec}s`,
                      })}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">{evt.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
          <FileVideo2 className="size-8 text-primary" aria-hidden="true" />
          <h3 className="mt-4 text-base font-semibold">{text("No signal sample recorded yet")}</h3>
          <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">
            {text(
              "Upload a local video with audio and video streams to inspect exploratory browser measurements.",
            )}
          </p>
          {legacyReportNeedsReview && (
            <p className="mt-3 max-w-md text-xs leading-5 text-chart-2" role="status">
              {text(
                "A previously saved report used unsupported authenticity metrics and is hidden. Re-run sampling to create a current report.",
              )}
            </p>
          )}
        </div>
      )}

      {reportHistory.length > 0 && onSelectReport && (
        <section
          aria-label={
            language === "es" ? "Historial de informes guardados" : "Saved report history"
          }
          className="rounded-xl border border-border bg-card p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-mono text-[10px] uppercase text-primary">
                {language === "es" ? "Historial persistido" : "PostgreSQL report history"}
              </p>
              <h3 className="mt-0.5 text-sm font-semibold">
                {language === "es"
                  ? `${reportHistory.length} informe(s) guardado(s) en este expediente`
                  : `${reportHistory.length} saved report(s) for this case`}
              </h3>
            </div>
            <Badge variant="outline" className="font-mono text-[10px] uppercase">
              {selectedReportId
                ? reportHistory.find((r) => r.reportId === selectedReportId)?.isLatest
                  ? "Latest"
                  : "Historical"
                : "Latest"}
            </Badge>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {reportHistory.map((item) => {
              const isSelected = (selectedReportId ?? reportHistory[0]?.reportId) === item.reportId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveReport(null);
                    setFaceEvidenceBundle(null);
                    onSelectReport(item.reportId);
                  }}
                  className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                    isSelected
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-foreground">{item.reportId}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[9px] uppercase">
                      {item.isLatest ? "Latest" : "Historical"}
                    </span>
                  </div>
                  <p className="mt-0.5 max-w-[220px] truncate">{item.fileName}</p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    {formatTimestamp(item.analyzedAt, { language, timezone })}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      )}

      <Suspense fallback={<Skeleton className="h-48 w-full rounded-xl" aria-busy="true" />}>
        <EvidenceReviewPanel
          bundle={faceEvidenceBundle}
          savedEvidenceSummary={!activeReport ? savedEvidenceSummary : null}
          savedEvidenceRecords={!activeReport ? savedEvidenceRecords : []}
          exportContext={
            displayReport
              ? {
                  caseId,
                  caseReference,
                  reportId: displayReport.reportId,
                  fileName: displayReport.fileName,
                  sha256: displayReport.sha256,
                  outcome: displayReport.interpretation.outcome,
                  analyzedAt: displayReport.analyzedAt,
                }
              : undefined
          }
          onExportAudit={
            displayReport && onRecordJsonExport
              ? () =>
                  onRecordJsonExport({
                    reportId: displayReport.reportId,
                    sha256: displayReport.sha256,
                  })
              : undefined
          }
          faceSampling={faceSampling}
          rppgAcquisition={rppgAcquisition}
          rppgProcessing={rppgProcessing}
          loading={running}
          error={error}
          language={language}
        />
      </Suspense>
    </div>
  );
}
