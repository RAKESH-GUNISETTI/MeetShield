import { useMemo } from "react";
import { AlertTriangle, AudioLines, Cpu, ScanFace, ShieldCheck, Waves } from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { Badge } from "@/components/ui/badge";
import type { EvidenceBundle } from "@/lib/forensic/evidence-schema";
import { classifyScreeningOutcome } from "@/lib/forensic/model-screening";
import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import type { FaceSamplingResult } from "@/lib/forensic/face-observation";
import type { RppgAcquisitionResult } from "@/lib/forensic/rppg-observation";
import type { RppgProcessingResult } from "@/lib/forensic/rppg-processing";
import type { SupportedLanguage } from "@/lib/preferences";
import type { SavedEvidenceSummary } from "@/lib/vault-storage";
import { workspaceText, type WorkspaceCopyKey } from "@/lib/workspace-copy";

type Props = {
  report: ForensicAnalysisReport;
  evidenceBundle: EvidenceBundle | null;
  savedEvidenceSummary?: SavedEvidenceSummary | null | undefined;
  faceSampling: FaceSamplingResult | null;
  rppgAcquisition: RppgAcquisitionResult | null;
  rppgProcessing: RppgProcessingResult | null;
  language: SupportedLanguage;
};

function statusCount(bundle: EvidenceBundle | null, status: string): number {
  return bundle?.evidence.filter((record) => record.status === status).length ?? 0;
}

export function CaseAnalysisResultsSummary({
  report,
  evidenceBundle,
  savedEvidenceSummary = null,
  faceSampling,
  rppgAcquisition,
  rppgProcessing,
  language,
}: Props) {
  const text = (key: WorkspaceCopyKey, values?: Record<string, string | number>) =>
    workspaceText(language, key, values);
  const usingPersistedSummary = !evidenceBundle && savedEvidenceSummary !== null;
  const evidenceCount = evidenceBundle
    ? evidenceBundle.evidence.length
    : (savedEvidenceSummary?.totalRecords ?? 0);
  const availableCount = evidenceBundle
    ? statusCount(evidenceBundle, "AVAILABLE")
    : (savedEvidenceSummary?.availableCount ?? 0);
  const insufficientCount = evidenceBundle
    ? statusCount(evidenceBundle, "INSUFFICIENT_QUALITY")
    : (savedEvidenceSummary?.insufficientQualityCount ?? 0);
  const unavailableCount = evidenceBundle
    ? statusCount(evidenceBundle, "UNAVAILABLE")
    : (savedEvidenceSummary?.unavailableCount ?? 0);
  const inconclusiveCount = evidenceBundle
    ? statusCount(evidenceBundle, "INCONCLUSIVE")
    : (savedEvidenceSummary?.inconclusiveCount ?? 0);
  const faceCoverage =
    faceSampling?.quality.faceVisibleSampleFraction ??
    savedEvidenceSummary?.faceVisibleSampleFraction ??
    null;
  const audioAvailable = report.mediaSpecs.hasAudio;
  const rppgStatus =
    rppgProcessing?.status ??
    rppgAcquisition?.quality.status ??
    savedEvidenceSummary?.rppgStatus ??
    "UNAVAILABLE";
  const spectrumData = useMemo(
    () =>
      rppgProcessing?.spectrum
        .filter((bin) => Number.isFinite(bin.frequencyHz) && Number.isFinite(bin.power))
        .map((bin) => ({
          frequencyHz: bin.frequencyHz,
          power: bin.power,
        })) ?? [],
    [rppgProcessing],
  );

  // Exploratory time-domain waveform: prefer processed POS signal when produced,
  // otherwise surface raw valid green-channel samples honestly (connectNulls={false}).
  const rppgWaveform = useMemo(() => {
    const processed = rppgProcessing?.processedSignal ?? [];
    const processedTs = rppgProcessing?.processedTimestampsSec ?? [];
    if (processed.length >= 2 && processed.length === processedTs.length) {
      return {
        kind: "POS_PROCESSED" as const,
        points: processed.map((value, idx) => ({
          timeSec: Number((processedTs[idx] ?? 0).toFixed(2)),
          value: Number(value.toFixed(4)),
        })),
      };
    }
    const obs = rppgAcquisition?.observations ?? [];
    if (obs.length >= 2) {
      return {
        kind: "RAW_GREEN" as const,
        points: obs.map((item) => ({
          timeSec: Number((item.actualTimestampSec ?? item.requestedTimestampSec).toFixed(2)),
          value:
            item.valid && typeof item.greenMean === "number" && Number.isFinite(item.greenMean)
              ? Number(item.greenMean.toFixed(2))
              : null,
        })),
      };
    }
    return { kind: "NONE" as const, points: [] };
  }, [rppgAcquisition, rppgProcessing]);

  const failedRppgConditions = useMemo(
    () => rppgProcessing?.qualityConditions.filter((c) => c.status === "FAIL") ?? [],
    [rppgProcessing],
  );

  const rppgDiagnosticSummary = useMemo(() => {
    if (failedRppgConditions.length > 0) {
      const primary = failedRppgConditions[0]!;
      return primary.observed
        ? `${primary.description} (${primary.observed})`
        : primary.description;
    }
    const nonBoilerplateLimitation = rppgProcessing?.limitations?.find(
      (line) => !line.startsWith("Linear interpolation fills evenly spaced"),
    );
    return (
      nonBoilerplateLimitation ??
      rppgProcessing?.limitations?.[0] ??
      rppgAcquisition?.limitations?.[0] ??
      savedEvidenceSummary?.rppgReason ??
      null
    );
  }, [failedRppgConditions, rppgAcquisition, rppgProcessing, savedEvidenceSummary]);

  const rppgTelemetryLine = useMemo(() => {
    const parts: string[] = [];
    const obs = rppgAcquisition?.observations ?? [];
    if (obs.length > 0) {
      const validCount = obs.filter((o) => o.valid).length;
      parts.push(
        `Valid ${validCount}/${obs.length} (${((validCount / obs.length) * 100).toFixed(1)}%)`,
      );
    }
    const rateHz =
      rppgProcessing?.effectiveInputRateHz ?? rppgAcquisition?.quality.effectiveSampleRateHz;
    if (typeof rateHz === "number" && Number.isFinite(rateHz)) {
      parts.push(`Eff. rate ${rateHz.toFixed(1)} Hz`);
    }
    const spanSec =
      rppgProcessing?.analysisDurationSec ?? rppgAcquisition?.quality.usableDurationSec;
    if (typeof spanSec === "number" && Number.isFinite(spanSec)) {
      parts.push(`Span ${spanSec.toFixed(2)} s / 10 s min`);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [rppgAcquisition, rppgProcessing]);

  const qualityGateTiles = useMemo(() => {
    const tiles: Array<{
      key: string;
      group: string;
      label: string;
      status: "PASS" | "FAIL" | "NOT_EVALUATED";
      detail: string;
    }> = [];
    for (const c of rppgProcessing?.qualityConditions ?? []) {
      tiles.push({
        key: `proc-${c.id}`,
        group: "rPPG Processing",
        label: c.id.replaceAll("_", " "),
        status: c.status,
        detail: c.observed ? `${c.description} Observed: ${c.observed}` : c.description,
      });
    }
    for (const c of rppgAcquisition?.quality.conditions ?? []) {
      tiles.push({
        key: `acq-${c.id}`,
        group: "rPPG Acquisition",
        label: c.id.replaceAll("_", " "),
        status: c.status,
        detail: c.observed ? `${c.description} Observed: ${c.observed}` : c.description,
      });
    }
    for (const c of rppgAcquisition?.spatialStability.conditions ?? []) {
      tiles.push({
        key: `spat-${c.id}`,
        group: "Spatial Continuity",
        label: c.id.replaceAll("_", " "),
        status: c.status,
        detail: c.observed ? `${c.description} Observed: ${c.observed}` : c.description,
      });
    }
    return tiles;
  }, [rppgAcquisition, rppgProcessing]);

  const timelineData = useMemo(
    () =>
      report.timeline.map((event) => ({
        sampleIndex: event.sampleIndex,
        audio: event.audioEnergy,
        video: event.frameChange,
      })),
    [report.timeline],
  );

  const visualScreeningRecord =
    evidenceBundle?.evidence.find(
      (record) => record.id === "visual-pretrained-deepfake-screening",
    ) ?? null;
  const audioScreeningRecord =
    evidenceBundle?.evidence.find((record) => record.id === "audio-pretrained-spoof-screening") ??
    null;
  const visualScreeningOutcome = classifyScreeningOutcome({
    status: visualScreeningRecord?.status === "AVAILABLE" ? "AVAILABLE" : "UNAVAILABLE",
    score:
      typeof visualScreeningRecord?.measurement.value === "number"
        ? visualScreeningRecord.measurement.value
        : null,
  });
  const audioScreeningOutcome = classifyScreeningOutcome({
    status: audioScreeningRecord?.status === "AVAILABLE" ? "AVAILABLE" : "UNAVAILABLE",
    score:
      typeof audioScreeningRecord?.measurement.value === "number"
        ? audioScreeningRecord.measurement.value
        : null,
  });

  return (
    <section
      className="space-y-5 rounded-xl border border-primary/25 bg-card p-5 sm:p-6"
      aria-labelledby="analysis-results-summary-heading"
    >
      <div className="flex flex-col justify-between gap-3 border-b border-border pb-4 sm:flex-row sm:items-start">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-widest text-primary">
            {text("Graphical case results")}
          </p>
          <h3 id="analysis-results-summary-heading" className="mt-1 text-xl font-semibold">
            {text("Case analysis summary")}
          </h3>
        </div>
        <Badge
          variant="outline"
          className="w-fit border-chart-2/40 bg-chart-2/10 font-mono text-[11px] uppercase text-chart-2"
        >
          {text("INCONCLUSIVE")}
        </Badge>
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        <div className="rounded-lg border border-border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <ScanFace className="size-4 text-primary" aria-hidden="true" />
            {text("Video and face evidence")}
          </div>
          <p className="mt-2 font-mono text-2xl font-semibold">
            {faceCoverage === null || faceCoverage === undefined
              ? text("Unavailable")
              : `${(faceCoverage * 100).toFixed(1)}%`}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {faceSampling ||
            (savedEvidenceSummary?.faceVisibleSampleFraction !== undefined &&
              savedEvidenceSummary?.faceVisibleSampleFraction !== null)
              ? text("Visible-face sample fraction. Geometry is technical, not identity evidence.")
              : text("Face evidence was not produced for this analysis.")}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <AudioLines className="size-4 text-primary" aria-hidden="true" />
            {text("Audio evidence")}
          </div>
          <p className="mt-2 font-mono text-2xl font-semibold">
            {audioAvailable
              ? report.quality.audio.durationSec === null
                ? text("Unavailable")
                : `${report.quality.audio.durationSec.toFixed(2)} s`
              : language === "es"
                ? "Sin pista de audio"
                : "No audio track"}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {audioAvailable
              ? text(
                  "Decoded-buffer-relative audio evidence. No container source clock is inferred.",
                )
              : language === "es"
                ? "El archivo de video no contiene pista de audio."
                : "This media container has no audio stream (video-only clip)."}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Waves className="size-4 text-primary" aria-hidden="true" />
            {text("rPPG evidence")}
          </div>
          <p className="mt-2 font-mono text-2xl font-semibold">{rppgStatus.replaceAll("_", " ")}</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {rppgStatus !== "AVAILABLE" && rppgDiagnosticSummary
              ? rppgDiagnosticSummary
              : text("Experimental optical processing only. No physiological estimate is claimed.")}
          </p>
          {rppgTelemetryLine && (
            <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">
              {rppgTelemetryLine}
            </p>
          )}
        </div>
      </div>

      {(visualScreeningRecord || audioScreeningRecord) && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/15 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Cpu className="size-4 text-primary" aria-hidden="true" />
              {language === "es"
                ? "Señales experimentales de cribado de IA"
                : "Experimental AI screening signals"}
            </div>
            <Badge variant="outline" className="font-mono text-[10px] uppercase">
              {language === "es" ? "EXPERIMENTAL · No calibrado" : "EXPERIMENTAL · Uncalibrated"}
            </Badge>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-md border border-border bg-card p-3.5 text-xs">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {language === "es" ? "Cribado visual (ViT INT8)" : "Visual screening (ViT INT8)"}
              </p>
              <p className="mt-1.5 text-sm font-semibold">{visualScreeningOutcome.label}</p>
              <p className="mt-1 font-mono text-xs text-muted-foreground">
                {visualScreeningRecord?.status === "AVAILABLE" &&
                typeof visualScreeningRecord.measurement.value === "number"
                  ? `Score ${visualScreeningRecord.measurement.value.toFixed(4)}${
                      visualScreeningRecord.preprocessing.configuration["sampleCount"]
                        ? ` · ${String(visualScreeningRecord.preprocessing.configuration["sampleCount"])} frame(s)`
                        : ""
                    }`
                  : (visualScreeningRecord?.explanation.limitations[0] ?? text("Unavailable"))}
              </p>
            </div>
            <div className="rounded-md border border-border bg-card p-3.5 text-xs">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">
                {language === "es" ? "Cribado de audio (AASIST)" : "Audio screening (AASIST)"}
              </p>
              <p className="mt-1.5 text-sm font-semibold">{audioScreeningOutcome.label}</p>
              <p className="mt-1 font-mono text-xs text-muted-foreground">
                {audioScreeningRecord?.status === "AVAILABLE" &&
                typeof audioScreeningRecord.measurement.value === "number"
                  ? `Score ${audioScreeningRecord.measurement.value.toFixed(4)}`
                  : (audioScreeningRecord?.explanation.limitations[0] ?? text("Unavailable"))}
              </p>
            </div>
          </div>
          <p className="text-[11px] leading-5 text-muted-foreground">
            {language === "es"
              ? "Las puntuaciones son señales experimentales no calibradas ejecutadas localmente. El modelo visual INT8 ViT está entrenado principalmente en imágenes generadas por IA (no en vídeos con intercambio facial) y puede arrojar valores muy bajos en deepfakes de intercambio facial; la ausencia de indicadores detectados no demuestra autenticidad y el dictamen general sigue siendo INCONCLUSIVE."
              : "Scores are uncalibrated experimental browser-local signals. The bundled INT8 ViT model is trained primarily on general AI-generated imagery (not face-swap deepfakes) and can score near 0.00 on face-swap videos; absence of detected indicators does not prove authenticity, and the overall case disposition remains INCONCLUSIVE."}
          </p>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0 rounded-lg border border-border p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold">{text("Normalized evidence timeline")}</h4>
              <p className="mt-1 text-xs text-muted-foreground">
                {text("Normalized window indices. Video and audio clocks remain separate.")}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {!audioAvailable && (
                <Badge variant="outline" className="font-mono text-[10px] uppercase">
                  {language === "es" ? "Sin pista de audio" : "No audio track"}
                </Badge>
              )}
              <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
            </div>
          </div>
          <figure className="m-0">
            <figcaption className="sr-only">
              {text("Normalized evidence timeline table")}
            </figcaption>
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={timelineData}
                  margin={{ top: 8, right: 10, left: -12, bottom: 16 }}
                >
                  <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                  <XAxis
                    dataKey="sampleIndex"
                    tickFormatter={(value) => `W${value}`}
                    tick={{ fontSize: 10 }}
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
                    tick={{ fontSize: 10 }}
                    label={{
                      value: "0–100",
                      angle: -90,
                      position: "insideLeft",
                      offset: 18,
                      fontSize: 10,
                      fill: "var(--muted-foreground)",
                    }}
                  />
                  <Tooltip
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
                    dataKey="audio"
                    name={text("Audio energy")}
                    stroke="var(--chart-1)"
                    fill="var(--chart-1)"
                    fillOpacity={0.16}
                    connectNulls={false}
                  />
                  <Area
                    type="monotone"
                    dataKey="video"
                    name={text("Video frame change")}
                    stroke="var(--chart-4)"
                    fill="var(--chart-4)"
                    fillOpacity={0.08}
                    connectNulls={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </figure>
          <table className="mt-3 w-full border-collapse text-left text-xs">
            <caption className="sr-only">{text("Normalized evidence timeline table")}</caption>
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-2 pr-2">{text("Window")}</th>
                <th className="py-2 pr-2">{text("Audio")}</th>
                <th className="py-2">{text("Video change")}</th>
              </tr>
            </thead>
            <tbody>
              {report.timeline.slice(0, 14).map((event) => (
                <tr key={event.id} className="border-b border-border/60 last:border-0">
                  <td className="py-2 pr-2 font-mono">W{event.sampleIndex}</td>
                  <td className="py-2 pr-2">{event.audioEnergy ?? text("Unavailable")}</td>
                  <td className="py-2">{event.frameChange ?? text("Unavailable")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="min-w-0 rounded-lg border border-border p-4">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold">{text("rPPG engineering spectrum")}</h4>
              <p className="mt-1 text-xs text-muted-foreground">
                {rppgProcessing?.effectiveInputRateHz
                  ? `Target 10 Hz · Eff. ${rppgProcessing.effectiveInputRateHz.toFixed(1)} Hz${
                      rppgProcessing.frequencyResolutionHz
                        ? ` · Δf ${rppgProcessing.frequencyResolutionHz.toFixed(3)} Hz`
                        : ""
                    } · No BPM claimed.`
                  : text("No physiological estimate or authenticity verdict is inferred.")}
              </p>
            </div>
            <Badge variant="outline" className="font-mono text-[10px] uppercase">
              {rppgStatus.replaceAll("_", " ")}
            </Badge>
          </div>
          {spectrumData.length > 0 ? (
            <>
              <figure className="m-0">
                <figcaption className="sr-only">
                  {text("rPPG engineering spectrum")} (Hz vs relative spectral power)
                </figcaption>
                <div className="h-52 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={spectrumData}
                      margin={{ top: 8, right: 10, left: -6, bottom: 16 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis
                        dataKey="frequencyHz"
                        tickFormatter={(value) =>
                          Number.isFinite(Number(value)) ? `${Number(value).toFixed(1)}` : ""
                        }
                        tick={{ fontSize: 10 }}
                        label={{
                          value: "Frequency [Hz]",
                          position: "insideBottom",
                          offset: -8,
                          fontSize: 10,
                          fill: "var(--muted-foreground)",
                        }}
                      />
                      <YAxis
                        tick={{ fontSize: 10 }}
                        tickFormatter={(value) =>
                          Number.isFinite(Number(value)) ? Number(value).toPrecision(2) : ""
                        }
                        label={{
                          value: "Power [a.u.]",
                          angle: -90,
                          position: "insideLeft",
                          offset: 12,
                          fontSize: 10,
                          fill: "var(--muted-foreground)",
                        }}
                      />
                      <Tooltip
                        formatter={(value: unknown) => [
                          typeof value === "number" && Number.isFinite(value)
                            ? value.toPrecision(4)
                            : "Unavailable",
                          text("Engineering spectral power"),
                        ]}
                        labelFormatter={(label: unknown) =>
                          typeof label === "number" && Number.isFinite(label)
                            ? `${label.toFixed(3)} Hz`
                            : ""
                        }
                        contentStyle={{
                          backgroundColor: "var(--popover)",
                          borderColor: "var(--border)",
                          borderRadius: "8px",
                          fontSize: "12px",
                        }}
                      />
                      <Legend wrapperStyle={{ fontSize: "11px", paddingTop: "4px" }} />
                      {typeof rppgProcessing?.dominantFrequencyHz === "number" && (
                        <ReferenceLine
                          x={rppgProcessing.dominantFrequencyHz}
                          stroke="var(--chart-1)"
                          strokeDasharray="4 3"
                          label={{
                            value: `${rppgProcessing.dominantFrequencyHz.toFixed(2)} Hz`,
                            position: "top",
                            fontSize: 10,
                            fill: "var(--chart-1)",
                          }}
                        />
                      )}
                      <Line
                        type="monotone"
                        dataKey="power"
                        name={text("Engineering spectral power")}
                        stroke="var(--chart-2)"
                        dot={false}
                        strokeWidth={2}
                        connectNulls={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </figure>
              <p className="mt-3 text-xs text-muted-foreground">
                {text("Spectrum source:")} {rppgProcessing?.engineVersion ?? text("Unavailable")}
              </p>
            </>
          ) : (
            <div
              role="status"
              className="flex min-h-52 flex-col items-center justify-center rounded-md border border-dashed border-border p-4 text-center"
            >
              <AlertTriangle className="size-5 text-chart-2" aria-hidden="true" />
              <p className="mt-2 text-sm font-medium">{text("Spectrum unavailable")}</p>
              <p className="mt-1 max-w-sm text-xs leading-5 text-muted-foreground">
                {rppgDiagnosticSummary ??
                  text(
                    "Insufficient quality or no supported experimental rPPG signal was produced.",
                  )}
              </p>
              {rppgTelemetryLine && (
                <p className="mt-2 font-mono text-[10px] text-muted-foreground">
                  {rppgTelemetryLine}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {(rppgWaveform.points.length > 0 || qualityGateTiles.length > 0) && (
        <div className="grid gap-4 xl:grid-cols-2">
          {rppgWaveform.points.length > 0 && (
            <div className="min-w-0 rounded-lg border border-border p-4">
              <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">
                    {rppgWaveform.kind === "POS_PROCESSED"
                      ? "rPPG POS-style waveform (exploratory)"
                      : "ROI green-channel trace (exploratory)"}
                  </h4>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {rppgWaveform.kind === "POS_PROCESSED"
                      ? "Detrended normalized optical signal vs source time. Not a validated heart-rate or BPM curve."
                      : "Unprocessed acquired ROI green mean (gaps preserved where frames failed screening). No pulse/BPM inferred."}
                  </p>
                </div>
                <Badge variant="outline" className="font-mono text-[10px] uppercase">
                  {rppgWaveform.kind === "POS_PROCESSED" ? "POS SIGNAL" : "RAW TRACE"}
                </Badge>
              </div>
              <figure className="m-0">
                <figcaption className="sr-only">
                  Exploratory time-domain rPPG signal plot (Time in seconds vs amplitude)
                </figcaption>
                <div className="h-44 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={rppgWaveform.points}
                      margin={{ top: 8, right: 10, left: -8, bottom: 16 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis
                        dataKey="timeSec"
                        tickFormatter={(v) => `${Number(v).toFixed(1)}`}
                        tick={{ fontSize: 10 }}
                        label={{
                          value: "Time [s]",
                          position: "insideBottom",
                          offset: -8,
                          fontSize: 10,
                          fill: "var(--muted-foreground)",
                        }}
                      />
                      <YAxis
                        tick={{ fontSize: 10 }}
                        label={{
                          value: rppgWaveform.kind === "POS_PROCESSED" ? "Norm." : "G mean",
                          angle: -90,
                          position: "insideLeft",
                          offset: 16,
                          fontSize: 10,
                          fill: "var(--muted-foreground)",
                        }}
                      />
                      <Tooltip
                        formatter={(value: unknown) => [
                          typeof value === "number" ? value.toFixed(3) : "Gap / invalid",
                          rppgWaveform.kind === "POS_PROCESSED" ? "POS amplitude" : "Green mean",
                        ]}
                        labelFormatter={(label: unknown) => `${Number(label).toFixed(2)} s`}
                        contentStyle={{
                          backgroundColor: "var(--popover)",
                          borderColor: "var(--border)",
                          borderRadius: "8px",
                          fontSize: "12px",
                        }}
                      />
                      <Line
                        type="monotone"
                        dataKey="value"
                        stroke="var(--chart-1)"
                        dot={false}
                        strokeWidth={1.75}
                        connectNulls={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </figure>
            </div>
          )}

          {qualityGateTiles.length > 0 && (
            <div className="min-w-0 rounded-lg border border-border p-4">
              <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Quality-gate diagnostic matrix</h4>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Actual recorded checks across rPPG acquisition, processing, and spatial
                    continuity. Hover any tile for observed values.
                  </p>
                </div>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {qualityGateTiles.filter((t) => t.status === "PASS").length} pass ·{" "}
                  {qualityGateTiles.filter((t) => t.status === "FAIL").length} fail ·{" "}
                  {qualityGateTiles.filter((t) => t.status === "NOT_EVALUATED").length} unassessed
                </span>
              </div>
              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-3"
                role="list"
                aria-label="rPPG quality-gate diagnostic matrix"
              >
                {qualityGateTiles.map((tile) => (
                  <div
                    key={tile.key}
                    role="listitem"
                    title={`${tile.group}: ${tile.detail}`}
                    className={`rounded-md border px-2.5 py-2 text-[10px] leading-tight ${
                      tile.status === "PASS"
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : tile.status === "FAIL"
                          ? "border-destructive/45 bg-destructive/10 text-destructive"
                          : "border-border bg-muted/30 text-muted-foreground"
                    }`}
                  >
                    <p className="font-mono text-[9px] uppercase opacity-75">{tile.group}</p>
                    <p className="mt-0.5 truncate font-medium">{tile.label}</p>
                    <p className="mt-0.5 font-mono uppercase">{tile.status.replaceAll("_", " ")}</p>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-[11px] leading-4 text-muted-foreground">
                Signal quality and cross-region continuity are supporting technical evidence only; a
                missing or degraded rPPG signal is not evidence of manipulation on short (&lt; 10
                s), compressed, or low-quality clips.
              </p>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-border px-3 py-2 text-xs">
          <span className="text-muted-foreground">
            {usingPersistedSummary
              ? language === "es"
                ? "Registros persistidos"
                : "Evidence records (saved)"
              : text("Evidence records")}
          </span>
          <strong className="mt-1 block font-mono text-base">{evidenceCount}</strong>
        </div>
        <div className="rounded-lg border border-border px-3 py-2 text-xs">
          <span className="text-muted-foreground">{text("Available")}</span>
          <strong className="mt-1 block font-mono text-base text-chart-1">{availableCount}</strong>
        </div>
        <div className="rounded-lg border border-border px-3 py-2 text-xs">
          <span className="text-muted-foreground">{text("Insufficient or inconclusive")}</span>
          <strong className="mt-1 block font-mono text-base text-chart-2">
            {insufficientCount + inconclusiveCount}
          </strong>
        </div>
        <div className="rounded-lg border border-border px-3 py-2 text-xs">
          <span className="text-muted-foreground">{text("Unavailable")}</span>
          <strong className="mt-1 block font-mono text-base text-muted-foreground">
            {unavailableCount}
          </strong>
        </div>
      </div>

      <div className="rounded-lg border border-chart-2/35 bg-chart-2/10 p-4 text-xs leading-5">
        <p className="flex items-start gap-2 font-semibold">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-chart-2" aria-hidden="true" />
          {text("Why this remains inconclusive")}
        </p>
        <p className="mt-2 text-muted-foreground">
          {text(
            "The summary shows only produced measurements and quality outcomes. Missing or insufficient evidence is not negative evidence, and no AV offset or physiological result is inferred.",
          )}
        </p>
      </div>
    </section>
  );
}
