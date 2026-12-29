import { render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RetentionControlsPanel } from "@/components/RetentionControlsPanel";
import { CaseAnalysisResultsSummary } from "@/components/CaseAnalysisResultsSummary";
import type { ForensicAnalysisReport } from "@/lib/forensic-engine";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const dummyReport: ForensicAnalysisReport = {
  reportId: "FR-SILENT01",
  analyzedAt: "2026-12-27T10:00:00.000Z",
  fileName: "silent.mp4",
  mimeType: "video/mp4",
  fileSizeBytes: 1024,
  sha256: "c".repeat(64),
  engineVersion: "test",
  processingMode: "ON_DEVICE_BROWSER",
  scanResult: {
    status: "CLEAN",
    detectedFormat: "MP4",
    mimeType: "video/mp4",
    checkedAt: "2026-12-27T10:00:00.000Z",
    scannerEngine: "meetshield-structural-check-v1",
    sha256: "c".repeat(64),
    sizeBytes: 1024,
    rejectionReason: "",
  },
  mediaSpecs: {
    durationSec: 4,
    width: 320,
    height: 240,
    hasAudio: true,
    hasVideo: true,
    frameRate: null,
  },
  quality: {
    status: "LIMITED",
    rulesVersion: "v1",
    findings: [],
    video: {
      brightness: "WITHIN_SCREENING_RANGE",
      averageSampledMotion: 0,
      faceCoverage: null,
      frameRate: null,
    },
    audio: {
      durationSec: 4,
      clippingSampleFraction: 0,
      silentWindowFraction: 1,
    },
  },
  interpretation: {
    outcome: "INCONCLUSIVE",
    rulesVersion: "meetshield-interpretation-v1",
    limitations: [],
    audioVideoSynchronization: { status: "UNAVAILABLE", reason: "Unmapped." },
    rPPG: { status: "UNAVAILABLE", reason: "No face." },
  },
  sampling: {
    sampleCount: 4,
    videoTimestampBasis: "video.currentTime",
    audioTimestampBasis: "decoded_buffer_relative",
    activityCorrelationBasis: "normalized_window_index",
  },
  measurements: {
    averageLuminance: 93,
    averageFrameEdgeDifference: 1,
    sampledAudioDynamicRangeDb: 0,
    activityCorrelation: null,
  },
  timeline: [],
};

describe("Production hardening UI checks", () => {
  it("disables Retain buttons under ZERO_RETENTION and explains Analyst policy restriction", () => {
    const file = new File([new Uint8Array([1, 2, 3])], "sample-av.mp4", { type: "video/mp4" });
    render(
      <RetentionControlsPanel
        caseId="00000000-0000-0000-0000-000000000001"
        retention={{
          policy: "ZERO_RETENTION",
          legalHoldReason: "",
          expiresAt: null,
          retainedMediaPath: null,
          retainedMediaName: null,
          retainedMediaBytes: 0,
          retainedMediaSha256: null,
          scanStatus: "NOT_RETAINED",
          updatedAt: "2026-12-27T10:00:00.000Z",
          autoPurgedAt: null,
        }}
        role="ANALYST"
        language="en"
        timezone="UTC"
        lastAnalyzedFile={file}
        relationalWritesAvailable={true}
        onUpdatePolicy={vi.fn()}
        onRetainFile={vi.fn()}
        onPurgeMedia={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /Retain "sample-av.mp4"/i })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(/Zero-Retention is active/i);
    expect(screen.getByRole("note")).toHaveTextContent(/cannot modify retention policies/i);
  });

  it("displays persisted evidence counts, 0.0% face coverage, and INSUFFICIENT QUALITY rPPG after reload", () => {
    render(
      <CaseAnalysisResultsSummary
        report={dummyReport}
        evidenceBundle={null}
        savedEvidenceSummary={{
          schemaVersion: "meetshield-evidence-v1",
          totalRecords: 504,
          availableCount: 400,
          unavailableCount: 4,
          insufficientQualityCount: 100,
          inconclusiveCount: 0,
          ruleTracesCount: 8,
          faceVisibleSampleFraction: 0,
          rppgStatus: "INSUFFICIENT_QUALITY",
        }}
        faceSampling={null}
        rppgAcquisition={null}
        rppgProcessing={null}
        language="en"
      />,
    );

    expect(screen.getByText("504")).toBeInTheDocument();
    expect(screen.getByText("400")).toBeInTheDocument();
    expect(screen.getByText("0.0%")).toBeInTheDocument();
    expect(screen.getAllByText("INSUFFICIENT QUALITY").length).toBeGreaterThanOrEqual(2);
  });
});
