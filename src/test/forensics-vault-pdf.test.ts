import { describe, expect, it } from "vitest";

import {
  parseForensicAnalysisReport,
  runBrowserForensicAnalysis,
  type ForensicAnalysisReport,
} from "@/lib/forensic-engine";
import { EvidenceBundleSchema } from "@/lib/forensic/evidence-schema";
import { generateForensicPdfBlob } from "@/lib/pdf-report";
import { computeExpiryIso, nextCaseStatusForDecision } from "@/lib/vault-storage";

describe("Signal sampling, retention expiry, and PDF dossier generation", () => {
  it("rejects undecodable media instead of returning fallback measurements", async () => {
    const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x02]);
    const file = new File([webmBytes], "not-a-decodable-video.webm", { type: "video/webm" });
    await expect(runBrowserForensicAnalysis(file)).rejects.toThrow();
  });

  it("maps review decisions and retention policies to expected states", () => {
    expect(nextCaseStatusForDecision("APPROVE")).toBe("CLOSED");
    expect(nextCaseStatusForDecision("REJECT")).toBe("CLOSED");
    expect(nextCaseStatusForDecision("FLAG")).toBe("PENDING_REVIEW");
    expect(nextCaseStatusForDecision("ESCALATE")).toBe("PENDING_REVIEW");

    const base = new Date("2026-01-01T00:00:00.000Z");
    expect(computeExpiryIso("ZERO_RETENTION", base)).toBeNull();
    expect(computeExpiryIso("LEGAL_HOLD", base)).toBeNull();
    expect(computeExpiryIso("30_DAYS", base)).toBe("2026-01-31T00:00:00.000Z");
  });

  it("outputs a valid branded PDF that labels signal measurements as unvalidated", async () => {
    const report: ForensicAnalysisReport = {
      reportId: "FR-12345678",
      analyzedAt: "2026-12-02T12:00:00.000Z",
      engineVersion: "MeetShield Browser Signal Sampler v3.0",
      processingMode: "ON_DEVICE_BROWSER",
      fileName: "board-briefing.webm",
      fileSizeBytes: 1024,
      mimeType: "video/webm",
      sha256: "1234567890abcdef".repeat(4),
      scanResult: {
        status: "CLEAN",
        sha256: "1234567890abcdef".repeat(4),
        detectedFormat: "WEBM",
        mimeType: "video/webm",
        sizeBytes: 1024,
        checkedAt: "2026-12-02T12:00:00.000Z",
        scannerEngine: "meetshield-structural-inspection-v2",
      },
      mediaSpecs: {
        durationSec: 8,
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
            message:
              "Basic technical screening thresholds passed; this is not forensic validation or evidence of authenticity.",
          },
        ],
        audio: {
          durationSec: 8,
          clippingSampleFraction: 0,
          silentWindowFraction: 0,
        },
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
        audioVideoSynchronization: {
          status: "UNAVAILABLE",
          reason:
            "No validated mouth-motion/audio alignment method or trustworthy decoded track-offset mapping is available.",
        },
        rPPG: {
          status: "UNAVAILABLE",
          reason:
            "No face-landmark detector or validated face-region physiological-signal pipeline is available.",
        },
        limitations: ["Exploratory measurements only."],
      },
      sampling: {
        sampleCount: 1,
        videoTimestampBasis: "HTMLVideoElement media timeline.",
        audioTimestampBasis:
          "Decoded audio is bucketed from zero; container track offsets are unverified.",
        activityCorrelationBasis: "Equal normalized window indices only.",
      },
      measurements: {
        averageLuminance: 120.4,
        averageFrameEdgeDifference: 22.18,
        sampledAudioDynamicRangeDb: 31.2,
        activityCorrelation: 0.42,
      },
      timeline: [
        {
          id: "evt-1",
          sampleIndex: 1,
          timestampSec: 0.3,
          audioTimestampSec: 0.25,
          label: "Sampled audio and frame activity",
          audioEnergy: 51,
          frameChange: 27,
          detail: "Exploratory values only.",
        },
      ],
    };
    expect(parseForensicAnalysisReport(report)).toEqual(report);
    expect(EvidenceBundleSchema.safeParse(report).success).toBe(false);
    expect(parseForensicAnalysisReport({ reportId: "legacy", overallConfidence: 99 })).toBeNull();

    const { blob, fileName } = await generateForensicPdfBlob({
      caseRecord: {
        id: "11111111-1111-1111-1111-111111111111",
        owner_id: "22222222-2222-2222-2222-222222222222",
        title: "Q4 Treasury Wire Briefing",
        source_context: "Verify executive authorization call.",
        status: "PENDING_REVIEW",
        created_at: "2026-12-01T10:00:00.000Z",
        updated_at: "2026-12-02T12:00:00.000Z",
      },
      caseReference: "MS-11111111",
      vault: {
        forensicReport: report,
        legacyForensicReport: false,
        retention: {
          policy: "30_DAYS",
          legalHoldReason: "",
          expiresAt: "2027-01-01T00:00:00.000Z",
          retainedMediaPath: null,
          retainedMediaName: null,
          retainedMediaBytes: 0,
          retainedMediaSha256: null,
          scanStatus: "NOT_RETAINED",
          updatedAt: "2026-12-02T12:00:00.000Z",
          autoPurgedAt: null,
        },
        decisions: [
          {
            id: "dec-1",
            decision: "FLAG",
            comment: "Manual inspection of window 4 requested.",
            reasonCode: "AV_SYNC_DESYNC_DETECTED",
            reviewerId: "22222222-2222-2222-2222-222222222222",
            reviewerName: "Alex Mercer",
            reviewerRole: "LEAD_INVESTIGATOR",
            previousStatus: "OPEN",
            nextStatus: "PENDING_REVIEW",
            reportSha256: report.sha256,
            createdAt: "2026-12-02T12:05:00.000Z",
          },
        ],
        auditTrail: [
          {
            id: "aud-1",
            action: "forensic.analyzed",
            actorId: "22222222-2222-2222-2222-222222222222",
            actorName: "Alex Mercer",
            actorRole: "LEAD_INVESTIGATOR",
            summary: "Completed browser-native scan.",
            metadata: { engineVersion: report.engineVersion },
            createdAt: "2026-12-02T12:02:00.000Z",
          },
        ],
      },
      investigator: {
        name: "Alex Mercer",
        email: "alex@meetshield.test",
        role: "LEAD_INVESTIGATOR",
        badgeId: "INV-222222",
        organization: "MeetShield Security",
        language: "en",
        timezone: "UTC",
      },
    });

    expect(fileName).toBe("MeetShield-MS-11111111-Case-Summary.pdf");
    expect(blob.type).toBe("application/pdf");
    expect(blob.size).toBeGreaterThan(1500);
    const pdfSourceBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read PDF blob"));
      reader.readAsArrayBuffer(blob);
    });
    const pdfSource = new TextDecoder().decode(new Uint8Array(pdfSourceBuffer));
    expect(pdfSource).toContain("point-in-time snapshot");
    expect(pdfSource).toContain("PostgreSQL");
    expect(pdfSource).toContain("SHA-256");
    expect(pdfSource).toContain("append-only audit");
    const pdfPrefix = new TextDecoder().decode(new Uint8Array(pdfSourceBuffer.slice(0, 5)));
    expect(pdfPrefix).toBe("%PDF-");
  });

  it("includes browser-session report and meetshield-evidence-v1 counts without overlapping timeline timestamps", async () => {
    const { createFaceSamplingResult } = await import("@/lib/forensic/face-sampling");
    const { createFaceEvidenceBundle } = await import("@/lib/forensic/face-evidence-adapter");
    const sessionBundle = createFaceEvidenceBundle(createFaceSamplingResult([], "UNAVAILABLE"));
    const sessionReport: ForensicAnalysisReport = {
      reportId: "FR-SESSION99",
      analyzedAt: "2026-12-11T10:00:00.000Z",
      engineVersion: "MeetShield Browser Signal Sampler v4.0",
      processingMode: "ON_DEVICE_BROWSER",
      fileName: "session-clip.webm",
      fileSizeBytes: 2048,
      mimeType: "video/webm",
      sha256: "f".repeat(64),
      scanResult: {
        status: "CLEAN",
        sha256: "f".repeat(64),
        detectedFormat: "WEBM",
        mimeType: "video/webm",
        sizeBytes: 2048,
        checkedAt: "2026-12-11T10:00:00.000Z",
        scannerEngine: "meetshield-structural-inspection-v2",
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
        rulesVersion: "meetshield-quality-gates-v1",
        findings: [],
        audio: { durationSec: 4, clippingSampleFraction: 0, silentWindowFraction: 0 },
        video: {
          brightness: "WITHIN_SCREENING_RANGE",
          averageSampledMotion: 0.05,
          faceCoverage: null,
          frameRate: null,
        },
      },
      interpretation: {
        outcome: "INCONCLUSIVE",
        rulesVersion: "meetshield-quality-gates-v1",
        audioVideoSynchronization: { status: "UNAVAILABLE", reason: "Unavailable." },
        rPPG: { status: "UNAVAILABLE", reason: "Unavailable." },
        limitations: ["Exploratory only."],
      },
      sampling: {
        sampleCount: 1,
        videoTimestampBasis: "HTMLVideoElement media timeline.",
        audioTimestampBasis: "Decoded-buffer-relative.",
        activityCorrelationBasis: "Normalized indices only.",
      },
      measurements: {
        averageLuminance: 90,
        averageFrameEdgeDifference: 1.5,
        sampledAudioDynamicRangeDb: 12,
        activityCorrelation: 0.25,
      },
      timeline: [
        {
          id: "sample-1",
          sampleIndex: 1,
          timestampSec: 0.75,
          audioTimestampSec: 0.7,
          label: "Exploratory media sample",
          audioEnergy: 40,
          frameChange: 10,
          detail: "Exploratory values.",
        },
      ],
    };

    const { blob } = await generateForensicPdfBlob({
      caseRecord: {
        id: "11111111-1111-1111-1111-111111111111",
        owner_id: "22222222-2222-2222-2222-222222222222",
        title: "Session Export Check",
        source_context: "Verify session report and evidence summary.",
        status: "OPEN",
        created_at: "2026-12-11T09:00:00.000Z",
        updated_at: "2026-12-11T10:00:00.000Z",
      },
      caseReference: "MS-11111111",
      vault: {
        forensicReport: null,
        legacyForensicReport: false,
        retention: {
          policy: "ZERO_RETENTION",
          legalHoldReason: "",
          expiresAt: null,
          retainedMediaPath: null,
          retainedMediaName: null,
          retainedMediaBytes: 0,
          retainedMediaSha256: null,
          scanStatus: "NOT_RETAINED",
          updatedAt: "2026-12-11T10:00:00.000Z",
          autoPurgedAt: null,
        },
        decisions: [],
        auditTrail: [],
      },
      sessionReport,
      sessionEvidenceBundle: sessionBundle,
      investigator: {
        name: "Alex Mercer",
        email: "alex@meetshield.test",
        role: "LEAD_INVESTIGATOR",
        badgeId: "INV-222222",
        language: "en",
        timezone: "UTC",
      },
    });

    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read PDF blob"));
      reader.readAsArrayBuffer(blob);
    });
    const pdfText = new TextDecoder().decode(new Uint8Array(buffer));
    expect(pdfText).toContain("FR-SESSION99");
    expect(pdfText).toContain("Browser-session only");
    expect(pdfText).toContain("meetshield-evidence-v1");
    expect(pdfText).toContain("V 0.75s / A 0.7s");
    const firstTrace = sessionBundle.ruleTraces[0];
    const firstEvidence = sessionBundle.evidence[0];
    expect(firstTrace).toBeDefined();
    expect(firstEvidence).toBeDefined();
    if (!firstTrace || !firstEvidence) throw new Error("Expected face evidence and rule trace.");
    expect(pdfText).toContain(`Rule ${firstTrace.ruleId} v${firstTrace.ruleVersion}`);
    const rationalePrefix = firstTrace.explanation.split(" ").slice(0, 3).join(" ");
    expect(pdfText).toContain(rationalePrefix);
    expect(pdfText).toContain(firstEvidence.method.id);
    expect(pdfText).toContain(firstEvidence.engine.version);
    expect(pdfText).not.toContain("(0.75s) Tj");
  });
});
