import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CaseAnalysisResultsSummary } from "@/components/CaseAnalysisResultsSummary";
import type { ForensicAnalysisReport } from "@/lib/forensic-engine";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeReport(): ForensicAnalysisReport {
  return {
    reportId: "FR-TEST",
    analyzedAt: "2026-12-16T00:00:00.000Z",
    engineVersion: "MeetShield Browser Signal Sampler v4.0",
    processingMode: "ON_DEVICE_BROWSER",
    fileName: "sample.webm",
    fileSizeBytes: 128,
    mimeType: "video/webm",
    sha256: "a".repeat(64),
    scanResult: {
      status: "CLEAN",
      sha256: "a".repeat(64),
      detectedFormat: "WEBM",
      mimeType: "video/webm",
      sizeBytes: 128,
      checkedAt: "2026-12-16T00:00:00.000Z",
      scannerEngine: "meetshield-structural-inspection-v2",
    },
    mediaSpecs: {
      durationSec: 10,
      width: 640,
      height: 360,
      hasAudio: true,
      hasVideo: true,
      frameRate: null,
    },
    quality: {
      status: "LIMITED",
      rulesVersion: "meetshield-quality-gates-v1",
      findings: [],
      audio: {
        durationSec: 10,
        clippingSampleFraction: 0,
        silentWindowFraction: 0,
      },
      video: {
        brightness: "WITHIN_SCREENING_RANGE",
        averageSampledMotion: null,
        faceCoverage: null,
        frameRate: null,
      },
    },
    interpretation: {
      outcome: "INCONCLUSIVE",
      rulesVersion: "meetshield-quality-gates-v1",
      audioVideoSynchronization: { status: "UNAVAILABLE", reason: "Not measured." },
      rPPG: { status: "UNAVAILABLE", reason: "Not measured." },
      limitations: ["Exploratory only."],
    },
    sampling: {
      sampleCount: 2,
      videoTimestampBasis: "HTML media timeline",
      audioTimestampBasis: "Decoded buffer zero",
      activityCorrelationBasis: "Normalized window indices",
    },
    measurements: {
      averageLuminance: 100,
      averageFrameEdgeDifference: 10,
      sampledAudioDynamicRangeDb: null,
      activityCorrelation: null,
    },
    timeline: [
      {
        id: "sample-1",
        sampleIndex: 1,
        timestampSec: 1,
        audioTimestampSec: 1,
        label: "Exploratory media sample",
        audioEnergy: 40,
        frameChange: 12,
        detail: "No inference.",
      },
      {
        id: "sample-2",
        sampleIndex: 2,
        timestampSec: 2,
        audioTimestampSec: 2,
        label: "Exploratory media sample",
        audioEnergy: null,
        frameChange: null,
        detail: "Unavailable measurement.",
      },
    ],
  };
}

describe("CaseAnalysisResultsSummary", () => {
  it("renders a graphical summary from actual report values and marks missing evidence as unavailable", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    render(
      <CaseAnalysisResultsSummary
        report={makeReport()}
        evidenceBundle={null}
        faceSampling={null}
        rppgAcquisition={null}
        rppgProcessing={null}
        language="en"
      />,
    );

    expect(screen.getByRole("heading", { name: "Case analysis summary" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Normalized evidence timeline" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "rPPG engineering spectrum" })).toBeInTheDocument();
    expect(screen.getByText("Spectrum unavailable")).toBeInTheDocument();
    expect(screen.getByText("Why this remains inconclusive")).toBeInTheDocument();
    expect(
      screen.getByRole("table", { name: "Normalized evidence timeline table" }),
    ).toBeInTheDocument();
  });

  it("localizes unavailable summary copy", () => {
    render(
      <CaseAnalysisResultsSummary
        report={makeReport()}
        evidenceBundle={null}
        faceSampling={null}
        rppgAcquisition={null}
        rppgProcessing={null}
        language="es"
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Resumen del análisis del expediente" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Espectro no disponible")).toBeInTheDocument();
  });

  it("surfaces failed rPPG quality-gate details instead of generic boilerplate and flags video-only audio", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const videoOnlyReport = makeReport();
    videoOnlyReport.mediaSpecs.hasAudio = false;
    videoOnlyReport.quality.audio.durationSec = null;

    render(
      <CaseAnalysisResultsSummary
        report={videoOnlyReport}
        evidenceBundle={null}
        faceSampling={null}
        rppgAcquisition={null}
        rppgProcessing={{
          engineVersion: "meetshield-rppg-processing-v1",
          configVersion: "meetshield-rppg-pos-v1",
          status: "INSUFFICIENT_QUALITY",
          processorStatus: "AVAILABLE",
          effectiveInputRateHz: 10,
          uniformProcessingRateHz: 10,
          analysisDurationSec: 15.2,
          frequencyResolutionHz: 0.039,
          maximumObservedGapSec: 0.1,
          inputSampleCount: 152,
          resampledSampleCount: 152,
          missingObservationFraction: 0,
          intervalVariationSec: 0,
          processedSignal: [0.1, -0.2, 0.3],
          processedTimestampsSec: [0, 0.1, 0.2],
          spectrum: [{ frequencyHz: 1.0, power: 2.1 }],
          dominantFrequencyHz: 1.0,
          spectralPeakProminence: 2.1,
          spectralConcentration: 0.09,
          qualityConditions: [
            {
              id: "SPECTRAL_SUPPORT",
              status: "FAIL",
              description:
                "A supported 0.5–3 Hz peak has prominence 3:1 and concentration 15 percent or greater.",
              observed: "prominence 2.10; concentration 9.0%",
            },
          ],
          limitations: [
            "Linear interpolation fills evenly spaced processing timestamps only; it is not retained as acquired evidence.",
          ],
        }}
        language="en"
      />,
    );

    expect(screen.getAllByText("No audio track").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/prominence 2\.10; concentration 9\.0%/)).toBeInTheDocument();
    expect(screen.queryByText(/Linear interpolation fills evenly spaced/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "rPPG POS-style waveform (exploratory)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("list", { name: "rPPG quality-gate diagnostic matrix" }),
    ).toBeInTheDocument();
  });
});
