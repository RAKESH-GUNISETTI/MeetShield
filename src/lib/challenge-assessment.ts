import type { FaceObservation } from "@/lib/forensic/face-observation";
import { FaceSampler } from "@/lib/forensic/face-sampler";
import {
  calculateFaceFrameDimensions,
  isAbortError,
  seekVideoFrame,
  throwIfAborted,
  waitForMediaEvent,
} from "@/lib/forensic/shared-frame-sampling";

export const CHALLENGE_ASSESSMENT_VERSION = "meetshield-challenge-assessment-v1";

export type ChallengePromptKind = "HEAD_TURN_LEFT_RIGHT" | "SPOKEN_PHRASE" | "COUNT_ALOUD";

export type ChallengeActionVerificationStatus =
  | "RESPONSE_CONSISTENT"
  | "ACTION_NOT_OBSERVED"
  | "INCONCLUSIVE"
  | "UNSUPPORTED_ACTION"
  | "NOT_PERFORMED";

export type ChallengeAssessmentSummary = {
  methodVersion: typeof CHALLENGE_ASSESSMENT_VERSION;
  promptKind: ChallengePromptKind;
  totalSamples: number;
  validSingleFaceSamples: number;
  multipleFaceSamples: number;
  noFaceSamples: number;
  leftExcursionObserved: boolean;
  rightExcursionObserved: boolean;
  orderedLeftThenRightObserved: boolean;
  yawExcursionThreshold: number | null;
  peakNegativeYawDelta: number | null;
  peakPositiveYawDelta: number | null;
  coverageFraction: number | null;
};

export type ChallengeAssessmentResult = {
  status: ChallengeActionVerificationStatus;
  reason: string;
  summary: ChallengeAssessmentSummary;
};

export type YawObservationSample = {
  timestampSec: number;
  status: FaceObservation["status"];
  detectedFaceCount: number;
  landmarkCoverage: number | null;
  horizontalYawProxy: number | null;
};

const MIN_TOTAL_SAMPLES = 6;
const MIN_VALID_SINGLE_FACE_SAMPLES = 5;
const MIN_COVERAGE_FRACTION = 0.6;
const MIN_LANDMARK_COVERAGE = 0.5;
const YAW_EXCURSION_THRESHOLD = 0.14;
const MAX_SAMPLE_GAP_SEC = 4.0;
const ASSESSMENT_SAMPLE_COUNT = 12;

export function classifyChallengePrompt(promptKind?: ChallengePromptKind, instruction?: string) {
  if (promptKind) return promptKind;
  const normalized = (instruction ?? "").toLowerCase();
  if (
    normalized.includes("turn slowly toward the left") ||
    normalized.includes("gira lentamente hacia la izquierda")
  ) {
    return "HEAD_TURN_LEFT_RIGHT" as const;
  }
  if (normalized.includes("count aloud") || normalized.includes("cuenta en voz alta")) {
    return "COUNT_ALOUD" as const;
  }
  return "SPOKEN_PHRASE" as const;
}

export function createNotPerformedAssessment(
  promptKind: ChallengePromptKind,
  reason = "Automated challenge-response assessment was not performed.",
): ChallengeAssessmentResult {
  return {
    status: "NOT_PERFORMED",
    reason,
    summary: {
      methodVersion: CHALLENGE_ASSESSMENT_VERSION,
      promptKind,
      totalSamples: 0,
      validSingleFaceSamples: 0,
      multipleFaceSamples: 0,
      noFaceSamples: 0,
      leftExcursionObserved: false,
      rightExcursionObserved: false,
      orderedLeftThenRightObserved: false,
      yawExcursionThreshold: null,
      peakNegativeYawDelta: null,
      peakPositiveYawDelta: null,
      coverageFraction: null,
    },
  };
}

export function createUnsupportedSpeechAssessment(
  promptKind: "SPOKEN_PHRASE" | "COUNT_ALOUD",
): ChallengeAssessmentResult {
  return {
    status: "UNSUPPORTED_ACTION",
    reason:
      promptKind === "COUNT_ALOUD"
        ? "Automated spoken-digit verification is unavailable because no validated browser-local speech recognition model is installed. Human review of the local recording is required."
        : "Automated spoken-phrase verification is unavailable because no validated browser-local speech recognition model is installed. Human review of the local recording is required.",
    summary: {
      methodVersion: CHALLENGE_ASSESSMENT_VERSION,
      promptKind,
      totalSamples: 0,
      validSingleFaceSamples: 0,
      multipleFaceSamples: 0,
      noFaceSamples: 0,
      leftExcursionObserved: false,
      rightExcursionObserved: false,
      orderedLeftThenRightObserved: false,
      yawExcursionThreshold: null,
      peakNegativeYawDelta: null,
      peakPositiveYawDelta: null,
      coverageFraction: null,
    },
  };
}

/**
 * Pure heuristic evaluator for the head-turn challenge using non-identifying nose-to-cheek
 * horizontal asymmetry ratios. Never infers identity, liveness, or authenticity.
 *
 * Note on camera mirroring: front-facing webcam streams may be unmirrored (viewer right =
 * subject left) or mirrored, so we check whether distinct opposite-signed excursions occur
 * sequentially (either -then-+ or +then-) when documenting left/right directional response.
 */
export function assessHeadTurnYawSeries(
  samples: YawObservationSample[],
): ChallengeAssessmentResult {
  const totalSamples = samples.length;
  const multipleFaceSamples = samples.filter(
    (s) => s.status === "MULTIPLE_FACES" || s.detectedFaceCount > 1,
  ).length;
  const noFaceSamples = samples.filter(
    (s) => s.status === "NO_FACE" || s.detectedFaceCount === 0,
  ).length;

  const valid = samples
    .filter(
      (s): s is YawObservationSample & { horizontalYawProxy: number; landmarkCoverage: number } =>
        s.status === "FACE_AVAILABLE" &&
        s.detectedFaceCount === 1 &&
        Number.isFinite(s.timestampSec) &&
        s.landmarkCoverage !== null &&
        s.landmarkCoverage >= MIN_LANDMARK_COVERAGE &&
        s.horizontalYawProxy !== null &&
        Number.isFinite(s.horizontalYawProxy),
    )
    .sort((a, b) => a.timestampSec - b.timestampSec);

  const coverageFraction =
    totalSamples > 0 ? Number((valid.length / totalSamples).toFixed(3)) : null;

  const baseSummary: ChallengeAssessmentSummary = {
    methodVersion: CHALLENGE_ASSESSMENT_VERSION,
    promptKind: "HEAD_TURN_LEFT_RIGHT",
    totalSamples,
    validSingleFaceSamples: valid.length,
    multipleFaceSamples,
    noFaceSamples,
    leftExcursionObserved: false,
    rightExcursionObserved: false,
    orderedLeftThenRightObserved: false,
    yawExcursionThreshold: YAW_EXCURSION_THRESHOLD,
    peakNegativeYawDelta: null,
    peakPositiveYawDelta: null,
    coverageFraction,
  };

  if (multipleFaceSamples > 0) {
    return {
      status: "INCONCLUSIVE",
      reason: `Multiple faces were detected in ${multipleFaceSamples} sampled frame(s), preventing single-subject head-turn motion assessment. Human review is required.`,
      summary: baseSummary,
    };
  }

  if (totalSamples < MIN_TOTAL_SAMPLES || valid.length < MIN_VALID_SINGLE_FACE_SAMPLES) {
    return {
      status: "INCONCLUSIVE",
      reason: `Insufficient valid single-face samples (${valid.length}/${totalSamples}) to assess the requested head-turn sequence.`,
      summary: baseSummary,
    };
  }

  if ((coverageFraction ?? 0) < MIN_COVERAGE_FRACTION) {
    return {
      status: "INCONCLUSIVE",
      reason: `Valid face-landmark coverage (${Math.round((coverageFraction ?? 0) * 100)}%) was below the ${Math.round(MIN_COVERAGE_FRACTION * 100)}% quality gate.`,
      summary: baseSummary,
    };
  }

  let maxGap = 0;
  for (let i = 1; i < valid.length; i++) {
    const gap = (valid[i]?.timestampSec ?? 0) - (valid[i - 1]?.timestampSec ?? 0);
    if (gap > maxGap) maxGap = gap;
  }
  if (maxGap > MAX_SAMPLE_GAP_SEC) {
    return {
      status: "INCONCLUSIVE",
      reason: `A sampling gap of ${maxGap.toFixed(1)}s exceeded the ${MAX_SAMPLE_GAP_SEC.toFixed(1)}s continuity gate.`,
      summary: baseSummary,
    };
  }

  // Use the median yaw proxy across valid samples as the subject's neutral center reference.
  const sortedYaw = valid.map((s) => s.horizontalYawProxy).sort((a, b) => a - b);
  const mid = Math.floor(sortedYaw.length / 2);
  const baselineYaw =
    sortedYaw.length % 2 === 1
      ? (sortedYaw[mid] ?? 0)
      : ((sortedYaw[mid - 1] ?? 0) + (sortedYaw[mid] ?? 0)) / 2;

  let firstNegIdx = -1;
  let firstPosIdx = -1;
  let peakNeg = 0;
  let peakPos = 0;

  for (let i = 0; i < valid.length; i++) {
    const delta = (valid[i]?.horizontalYawProxy ?? 0) - baselineYaw;
    if (delta < peakNeg) peakNeg = delta;
    if (delta > peakPos) peakPos = delta;
    if (delta <= -YAW_EXCURSION_THRESHOLD && firstNegIdx === -1) firstNegIdx = i;
    if (delta >= YAW_EXCURSION_THRESHOLD && firstPosIdx === -1) firstPosIdx = i;
  }

  const leftExcursionObserved = firstNegIdx !== -1;
  const rightExcursionObserved = firstPosIdx !== -1;
  const hasSequentialOppositeTurns =
    leftExcursionObserved && rightExcursionObserved && firstNegIdx !== firstPosIdx;

  // Both opposite-signed excursions occurred at distinct timestamps. Because front-facing
  // webcams can mirror horizontally, polarity alone cannot establish camera-vs-subject left/right.
  const orderedLeftThenRightObserved = hasSequentialOppositeTurns;

  const summary: ChallengeAssessmentSummary = {
    ...baseSummary,
    leftExcursionObserved,
    rightExcursionObserved,
    orderedLeftThenRightObserved,
    peakNegativeYawDelta: Number(peakNeg.toFixed(4)),
    peakPositiveYawDelta: Number(peakPos.toFixed(4)),
  };

  if (hasSequentialOppositeTurns) {
    return {
      status: "RESPONSE_CONSISTENT",
      reason:
        "Observed opposite horizontal head-turn excursions relative to the subject baseline across valid single-face samples (technical motion cue only; camera mirroring can swap left/right polarity, and this does not prove identity, liveness, or authenticity).",
      summary,
    };
  }

  if (!leftExcursionObserved && !rightExcursionObserved) {
    const peakMag = Math.max(Math.abs(peakNeg), Math.abs(peakPos));
    if (peakMag >= YAW_EXCURSION_THRESHOLD * 0.6) {
      return {
        status: "INCONCLUSIVE",
        reason: `A small horizontal head motion (${peakMag.toFixed(2)}) was observed below the ${YAW_EXCURSION_THRESHOLD.toFixed(2)} excursion threshold. Human review is required.`,
        summary,
      };
    }
    return {
      status: "ACTION_NOT_OBSERVED",
      reason: `Across ${valid.length} clear single-face samples, no horizontal head-turn excursion meeting the ${YAW_EXCURSION_THRESHOLD.toFixed(2)} threshold was observed.`,
      summary,
    };
  }

  return {
    status: "ACTION_NOT_OBSERVED",
    reason: `Only one horizontal head-turn direction met the ${YAW_EXCURSION_THRESHOLD.toFixed(2)} excursion threshold; the second opposite turn was not observed across the sampled frames.`,
    summary,
  };
}

/**
 * Browser-local assessment runner for a recorded challenge blob.
 * Reuses the existing MediaPipe FaceSampler worker and releases all temporary resources.
 */
export async function assessChallengeVideoBlob(
  blob: Blob,
  input: {
    promptKind: ChallengePromptKind;
    recordedDurationSec: number;
    signal?: AbortSignal;
  },
): Promise<ChallengeAssessmentResult> {
  if (input.promptKind !== "HEAD_TURN_LEFT_RIGHT") {
    return createUnsupportedSpeechAssessment(input.promptKind);
  }
  if (
    typeof document === "undefined" ||
    typeof Worker === "undefined" ||
    typeof createImageBitmap === "undefined"
  ) {
    return {
      ...createNotPerformedAssessment(
        "HEAD_TURN_LEFT_RIGHT",
        "Local head-turn landmark assessment requires browser Web Worker and ImageBitmap support.",
      ),
      status: "INCONCLUSIVE",
    };
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  const url = URL.createObjectURL(blob);
  const sampler = new FaceSampler(input.signal);
  let canvas: HTMLCanvasElement | null = null;
  let context: CanvasRenderingContext2D | null = null;

  try {
    const metadataReady = waitForMediaEvent(
      video,
      "loadedmetadata",
      5000,
      "Timed out reading local challenge capture metadata.",
      input.signal,
    );
    video.src = url;
    await metadataReady;
    throwIfAborted(input.signal);

    // MediaRecorder WebM blobs may report Infinity duration until seeked; fall back to
    // the measured monotonic capture interval when valid.
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : input.recordedDurationSec;
    if (
      !Number.isFinite(duration) ||
      duration <= 0 ||
      video.videoWidth <= 0 ||
      video.videoHeight <= 0
    ) {
      return {
        ...createNotPerformedAssessment(
          "HEAD_TURN_LEFT_RIGHT",
          "Captured challenge media did not expose valid video dimensions or duration for local assessment.",
        ),
        status: "INCONCLUSIVE",
      };
    }

    await sampler.initialize();
    throwIfAborted(input.signal);
    if (sampler.getStatus() !== "AVAILABLE") {
      return {
        ...createNotPerformedAssessment(
          "HEAD_TURN_LEFT_RIGHT",
          sampler.getFailureReason() ?? "Local MediaPipe face processor was unavailable.",
        ),
        status: "INCONCLUSIVE",
      };
    }

    const dims = calculateFaceFrameDimensions(video.videoWidth, video.videoHeight, 480, 360);
    canvas = document.createElement("canvas");
    canvas.width = dims.width;
    canvas.height = dims.height;
    context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return {
        ...createNotPerformedAssessment(
          "HEAD_TURN_LEFT_RIGHT",
          "Canvas 2D context is unavailable for challenge assessment.",
        ),
        status: "INCONCLUSIVE",
      };
    }

    const sampleCount = Math.min(
      ASSESSMENT_SAMPLE_COUNT,
      Math.max(MIN_TOTAL_SAMPLES, Math.round(duration * 2)),
    );
    const samples: YawObservationSample[] = [];
    for (let i = 0; i < sampleCount; i++) {
      throwIfAborted(input.signal);
      const targetTime = Math.min(
        Math.max(0, duration - 0.05),
        (duration * (i + 0.5)) / sampleCount,
      );
      const actualTime = await seekVideoFrame(video, targetTime, input.signal);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const bitmap = await createImageBitmap(canvas);
      try {
        const obs = await sampler.processFrame({
          bitmap,
          captureSequence: i,
          requestedTimestampSec: targetTime,
          actualTimestampSec: actualTime,
          frameWidth: canvas.width,
          frameHeight: canvas.height,
        });
        const primaryFace = obs.faces[0] ?? null;
        samples.push({
          timestampSec: actualTime,
          status: obs.status,
          detectedFaceCount: obs.detectedFaceCount,
          landmarkCoverage: primaryFace?.landmarkCoverage ?? null,
          horizontalYawProxy: primaryFace?.horizontalYawProxy ?? null,
        });
      } finally {
        bitmap.close();
      }
    }

    return assessHeadTurnYawSeries(samples);
  } catch (error) {
    if (isAbortError(error)) {
      return createNotPerformedAssessment(
        "HEAD_TURN_LEFT_RIGHT",
        "Local challenge assessment was cancelled before completion.",
      );
    }
    return {
      ...createNotPerformedAssessment(
        "HEAD_TURN_LEFT_RIGHT",
        error instanceof Error
          ? `Local challenge assessment could not complete: ${error.message}`
          : "Local challenge assessment could not complete.",
      ),
      status: "INCONCLUSIVE",
    };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    sampler.close();
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // Ignore cleanup errors.
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
