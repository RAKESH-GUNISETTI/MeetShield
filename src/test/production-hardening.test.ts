// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyMigrations } from "../../server/db/migrator";
import type { DbClientLike, DbPoolLike } from "../../server/db/pool";
import {
  createOwnedCase,
  updateOwnedCaseDetails,
} from "../../server/repositories/cases.repository";
import { saveForensicReportMetadata } from "../../server/repositories/forensics.repository";
import {
  getCaseVaultBundleFromDb,
  recordReportExportAudit,
  retainExplicitMediaArtifact,
} from "../../server/repositories/retention.repository";
import type { AuthenticatedContext } from "../../server/auth/auth";
import type { ForensicAnalysisReport } from "@/lib/forensic-engine";
import type { EvidenceBundle } from "@/lib/forensic/evidence-schema";

function createPglitePool(pg: PGlite): DbPoolLike {
  let queue: Promise<void> = Promise.resolve();
  const run = async (
    sqlText: string | { text: string; values?: unknown[] },
    params?: readonly unknown[],
  ) => {
    const text = typeof sqlText === "string" ? sqlText : sqlText.text;
    const values = typeof sqlText === "string" ? params : (sqlText.values ?? params);
    if (!values || values.length === 0) {
      const results = await pg.exec(text);
      const last = results[results.length - 1];
      return { rows: (last?.rows ?? []) as never[], rowCount: last?.affectedRows ?? 0 };
    }
    const res = await pg.query(text, [...values]);
    return { rows: res.rows as never[], rowCount: res.affectedRows ?? res.rows.length };
  };
  return {
    query: run as DbPoolLike["query"],
    exec: (sql: string) => pg.exec(sql),
    async connect() {
      let release!: () => void;
      const wait = queue;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await wait;
      const client: DbClientLike & { release(): void } = {
        query: run as DbClientLike["query"],
        release: () => release(),
      };
      return client;
    },
    async end() {
      await pg.close();
    },
  };
}

function makeReport(
  reportId: string,
  sha256: string,
  fileName: string,
  analyzedAt: string,
): ForensicAnalysisReport {
  return {
    reportId,
    analyzedAt,
    fileName,
    mimeType: "video/mp4",
    fileSizeBytes: 12_345,
    sha256,
    engineVersion: "meetshield-phase1-test",
    processingMode: "ON_DEVICE_BROWSER",
    scanResult: {
      status: "CLEAN",
      detectedFormat: "MP4",
      mimeType: "video/mp4",
      checkedAt: analyzedAt,
      scannerEngine: "meetshield-structural-check-v1",
      sha256,
      sizeBytes: 12_345,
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
      rulesVersion: "meetshield-quality-gates-v1",
      findings: [
        {
          code: "DURATION_UNDER_5S",
          severity: "WARNING",
          message: "Clip is shorter than five seconds.",
        },
      ],
      video: {
        brightness: "WITHIN_SCREENING_RANGE",
        averageSampledMotion: 0.02,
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
      limitations: ["Not validated forensic evidence."],
      audioVideoSynchronization: {
        status: "UNAVAILABLE",
        reason: "Source clocks unmapped.",
      },
      rPPG: {
        status: "UNAVAILABLE",
        reason: "No face detected.",
      },
    },
    sampling: {
      sampleCount: 4,
      videoTimestampBasis: "video.currentTime",
      audioTimestampBasis: "decoded_buffer_relative",
      activityCorrelationBasis: "normalized_window_index",
    },
    measurements: {
      averageLuminance: 93.6,
      averageFrameEdgeDifference: 4.1,
      sampledAudioDynamicRangeDb: 0,
      activityCorrelation: null,
    },
    timeline: [],
  };
}

function makeBundle(_analyzedAt: string, faceCoverage: number): EvidenceBundle {
  return {
    schemaVersion: "meetshield-evidence-v1",
    evidence: [
      {
        id: "face-visible-sample-fraction",
        schemaVersion: "meetshield-evidence-v1",
        branch: "FACE_MOTION",
        category: "face_sampling_summary",
        status: "AVAILABLE",
        sourceInterval: null,
        measurement: {
          metric: "face_visible_sample_fraction",
          value: faceCoverage,
          unit: "fraction",
        },
        quality: {
          status: "PASS",
          conditions: [],
          summary: "All face sampling checks passed.",
        },
        uncertainty: {
          kind: "NOT_QUANTIFIED",
          lowerBound: null,
          upperBound: null,
          unit: null,
          intervalCoverage: null,
          explanation: "Deterministic sample fraction.",
        },
        method: {
          id: "meetshield-face-sampler",
          version: "1.0.0",
          evaluationStatus: "NOT_EVALUATED",
          evaluationReference: null,
        },
        engine: { id: "mediapipe-face-landmarker", version: "1.0.0" },
        preprocessing: { id: "video-frame-sampler", version: "1.0.0", configuration: {} },
        explanation: {
          templateId: "face-summary-v1",
          summary: `Visible face coverage measured at ${(faceCoverage * 100).toFixed(1)}%.`,
          limitations: [],
        },
      },
      {
        id: "rppg-processing-summary",
        schemaVersion: "meetshield-evidence-v1",
        branch: "RPPG",
        category: "rppg_processing_summary",
        status: "INSUFFICIENT_QUALITY",
        sourceInterval: null,
        measurement: {
          metric: "rppg_status",
          value: null,
          unit: "none",
        },
        quality: {
          status: "FAIL",
          conditions: [
            {
              id: "ROI_INTEGRITY",
              status: "FAIL",
              description: "No valid facial ROI frames were detected for rPPG processing.",
              observed: "0 valid frames",
            },
          ],
          summary: "Insufficient facial ROI frames for rPPG.",
        },
        uncertainty: {
          kind: "NOT_QUANTIFIED",
          lowerBound: null,
          upperBound: null,
          unit: null,
          intervalCoverage: null,
          explanation: "Insufficient facial signal quality.",
        },
        method: {
          id: "meetshield-rppg",
          version: "1.0.0",
          evaluationStatus: "NOT_EVALUATED",
          evaluationReference: null,
        },
        engine: { id: "rppg-processor", version: "1.0.0" },
        preprocessing: { id: "rppg-roi", version: "1.0.0", configuration: {} },
        explanation: {
          templateId: "rppg-summary-v1",
          summary: "Insufficient quality: no valid facial ROI frames were available.",
          limitations: [],
        },
      },
    ],
    ruleTraces: [],
  };
}

let pg: PGlite;
let pool: DbPoolLike;
const analystCtx: AuthenticatedContext = {
  userId: "user-analyst-hardening",
  email: "analyst@example.test",
  role: "ANALYST",
  displayName: "Hardening Analyst",
  image: null,
  sessionId: "sess-1",
};
const otherCtx: AuthenticatedContext = {
  userId: "user-other-hardening",
  email: "other@example.test",
  role: "ANALYST",
  displayName: "Other Analyst",
  image: null,
  sessionId: "sess-2",
};

beforeAll(async () => {
  pg = new PGlite();
  pool = createPglitePool(pg);
  await applyMigrations(pool);
  await pool.query(
    `INSERT INTO public."user" ("id", "name", "email", "role")
     VALUES ($1, $2, $3, 'ANALYST'), ($4, $5, $6, 'ANALYST')`,
    [
      analystCtx.userId,
      analystCtx.displayName,
      analystCtx.email,
      otherCtx.userId,
      otherCtx.displayName,
      otherCtx.email,
    ],
  );
}, 45_000);

afterAll(async () => {
  await pool.end();
});

describe("Production hardening: audit types, report history, persistence, validation & redirects", () => {
  it("preserves exact audit event types instead of coercing unknown events to report.exported", async () => {
    const created = await createOwnedCase(
      analystCtx,
      { title: "Audit Integrity Case", sourceContext: "Initial context" },
      pool,
    );
    await updateOwnedCaseDetails(
      analystCtx,
      created.id,
      { title: "Audit Integrity Case Updated" },
      pool,
    );
    const report1 = makeReport(
      "FR-11111111",
      "1".repeat(64),
      "clip-one.mp4",
      "2026-12-27T10:00:00.000Z",
    );
    await saveForensicReportMetadata(
      analystCtx,
      {
        caseId: created.id,
        report: report1,
        evidenceBundle: makeBundle("2026-12-27T10:00:00.000Z", 0),
      },
      pool,
    );
    await recordReportExportAudit(
      analystCtx,
      {
        caseId: created.id,
        format: "PDF",
        reportId: report1.reportId,
        sha256: report1.sha256,
      },
      pool,
    );

    const bundle = await getCaseVaultBundleFromDb(analystCtx, created.id, pool);
    const actions = bundle.auditTrail.map((entry) => entry.action);
    expect(actions).toContain("case.created");
    expect(actions).toContain("case.updated");
    expect(actions).toContain("forensic.analyzed");
    expect(actions).toContain("report.exported");
    // Only the actual export entry should have action === "report.exported".
    expect(actions.filter((a) => a === "report.exported")).toHaveLength(1);
  });

  it("preserves report history, persisted evidence records, and exact zero face coverage after reload", async () => {
    const created = await createOwnedCase(
      analystCtx,
      { title: "Multi-Report History Case", sourceContext: "" },
      pool,
    );
    const older = makeReport(
      "FR-AAAAAAAA",
      "a".repeat(64),
      "older.mp4",
      "2026-12-27T09:00:00.000Z",
    );
    const newer = makeReport(
      "FR-BBBBBBBB",
      "b".repeat(64),
      "newer.mp4",
      "2026-12-27T11:00:00.000Z",
    );

    await saveForensicReportMetadata(
      analystCtx,
      {
        caseId: created.id,
        report: older,
        evidenceBundle: makeBundle("2026-12-27T09:00:00.000Z", 0.5),
      },
      pool,
    );
    await saveForensicReportMetadata(
      analystCtx,
      {
        caseId: created.id,
        report: newer,
        evidenceBundle: makeBundle("2026-12-27T11:00:00.000Z", 0),
      },
      pool,
    );

    const latestVault = await getCaseVaultBundleFromDb(analystCtx, created.id, pool);
    expect(latestVault.forensicReport?.reportId).toBe("FR-BBBBBBBB");
    expect(latestVault.reportHistory).toHaveLength(2);
    expect(latestVault.reportHistory?.[0]?.isLatest).toBe(true);
    expect(latestVault.reportHistory?.[1]?.reportId).toBe("FR-AAAAAAAA");
    expect(latestVault.reportHistory?.[1]?.isLatest).toBe(false);
    // Exact 0 must survive serialization/reload (not turn into null / Unavailable).
    expect(latestVault.savedEvidenceSummary?.faceVisibleSampleFraction).toBe(0);
    expect(latestVault.savedEvidenceSummary?.rppgStatus).toBe("INSUFFICIENT_QUALITY");
    expect(latestVault.savedEvidenceRecords).toHaveLength(2);

    const historicalVault = await getCaseVaultBundleFromDb(
      analystCtx,
      created.id,
      pool,
      "FR-AAAAAAAA",
    );
    expect(historicalVault.forensicReport?.reportId).toBe("FR-AAAAAAAA");
    expect(historicalVault.savedEvidenceSummary?.faceVisibleSampleFraction).toBe(0.5);

    // Cross-user isolation: another user cannot read this case vault or export audit.
    const crossUserVault = await getCaseVaultBundleFromDb(otherCtx, created.id, pool);
    expect(crossUserVault.forensicReport).toBeNull();
    expect(crossUserVault.reportHistory).toHaveLength(0);
    await expect(
      recordReportExportAudit(otherCtx, { caseId: created.id, format: "PDF" }, pool),
    ).rejects.toThrow(/access denied|not found/i);
  });

  it("rejects whitespace-only case titles on both create and update and blocks retention under ZERO_RETENTION", async () => {
    await expect(
      createOwnedCase(analystCtx, { title: "    ", sourceContext: "x" }, pool),
    ).rejects.toThrow(/case title/i);

    const created = await createOwnedCase(
      analystCtx,
      { title: "Valid Title", sourceContext: "Initial" },
      pool,
    );
    await expect(
      updateOwnedCaseDetails(analystCtx, created.id, { title: "   \t  " }, pool),
    ).rejects.toThrow(/case title/i);

    await expect(
      retainExplicitMediaArtifact(
        analystCtx,
        {
          caseId: created.id,
          originalName: "sample.mp4",
          mimeType: "video/mp4",
          bytes: new Uint8Array([1, 2, 3, 4]),
        },
        { pool },
      ),
    ).rejects.toThrow(/Zero-Retention/i);
  });

  it("returns HTTP 302 server-side redirect to /auth for unauthenticated protected page requests", async () => {
    const serverMod = await import("../server");
    for (const protectedPath of ["/dashboard", "/cases", "/retention", "/profile", "/settings"]) {
      const res = await serverMod.default.fetch(
        new Request(`https://meetshield-ai.vercel.app${protectedPath}`),
        {},
        {},
      );
      expect(res.status).toBe(302);
      const location = res.headers.get("location") ?? "";
      expect(location).toContain("/auth?next=");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
});
