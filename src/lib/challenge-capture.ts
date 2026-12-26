import {
  classifyChallengePrompt,
  createNotPerformedAssessment,
  type ChallengeActionVerificationStatus,
  type ChallengeAssessmentResult,
  type ChallengeAssessmentSummary,
  type ChallengePromptKind,
} from "@/lib/challenge-assessment";
import type { SupportedLanguage } from "@/lib/preferences";
import { workspaceText, type WorkspaceCopyKey } from "@/lib/workspace-copy";

export type ChallengePrompt = {
  id: string;
  nonce: string;
  instruction: string;
  promptKind?: ChallengePromptKind | undefined;
  durationSec: number;
  createdAt: string;
  expiresAt: string;
  completed: boolean;
  caseId?: string | undefined;
  sessionId?: string | undefined;
};

export type ChallengeCaptureMetadata = {
  schemaVersion: "meetshield-challenge-v1";
  challengeId: string;
  nonce: string;
  caseId: string | null;
  sessionId: string | null;
  prompt: string;
  promptKind: ChallengePromptKind;
  createdAt: string;
  expiresAt: string;
  recordedAt: string;
  durationSec: number;
  requestedDurationSec: number;
  /** Browser monotonic recorder interval, not independently decoded media duration. */
  recordedDurationSec: number;
  recordedDurationBasis: "BROWSER_MONOTONIC_CAPTURE_INTERVAL";
  actionVerificationStatus: ChallengeActionVerificationStatus;
  actionAssessmentReason: string;
  actionAssessmentSummary: ChallengeAssessmentSummary;
  replayProtected: true;
  mediaMimeType: string;
  mediaBytes: number;
  sha256: string;
  storage: "SESSION_MEMORY_ONLY";
  interpretation: "NO_AUTHENTICITY_OR_IDENTITY_INFERENCE";
};

export class ChallengeReplayError extends Error {
  constructor(message = "Challenge nonce has already been used and cannot be replayed.") {
    super(message);
    this.name = "ChallengeReplayError";
  }
}

export class ChallengeReplayGuard {
  private readonly usedNonces = new Set<string>();

  hasUsed(nonce: string): boolean {
    return this.usedNonces.has(nonce);
  }

  consume(nonce: string): void {
    if (!nonce || this.usedNonces.has(nonce)) {
      throw new ChallengeReplayError();
    }
    this.usedNonces.add(nonce);
  }
}

const PROMPTS = [
  {
    key: "Face the camera and state: “MeetShield local verification response.”",
    kind: "SPOKEN_PHRASE",
  },
  {
    key: "Turn slowly toward the left, then toward the right.",
    kind: "HEAD_TURN_LEFT_RIGHT",
  },
  {
    key: "Count aloud from one through five while facing the camera.",
    kind: "COUNT_ALOUD",
  },
] as const satisfies readonly { key: WorkspaceCopyKey; kind: ChallengePromptKind }[];

function getSecureCrypto(): Crypto {
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.getRandomValues) {
    throw new Error("Secure random challenge generation is unavailable in this browser.");
  }
  return globalThis.crypto;
}

function createNonce(): string {
  const cryptoApi = getSecureCrypto();
  if (typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function secureRandomIndex(exclusiveMaximum: number): number {
  const cryptoApi = getSecureCrypto();
  const range = 0x1_0000_0000;
  const limit = range - (range % exclusiveMaximum);
  const sample = new Uint32Array(1);

  while (true) {
    cryptoApi.getRandomValues(sample);
    const value = sample[0] ?? 0;
    if (value < limit) return value % exclusiveMaximum;
  }
}

export function createChallengePrompt(
  now = new Date(),
  ttlSec = 300,
  language: SupportedLanguage = "en",
  binding?: { caseId?: string | undefined; sessionId?: string | undefined },
): ChallengePrompt {
  const promptIndex = secureRandomIndex(PROMPTS.length);
  const nonce = createNonce();
  const createdAt = now.toISOString();
  const selected = PROMPTS[promptIndex] ?? PROMPTS[0];
  return {
    id: `CH-${nonce.slice(0, 8).toUpperCase()}`,
    nonce,
    instruction: workspaceText(language, selected.key),
    promptKind: selected.kind,
    durationSec: 10,
    createdAt,
    expiresAt: new Date(now.getTime() + ttlSec * 1000).toISOString(),
    completed: false,
    ...(binding?.caseId ? { caseId: binding.caseId } : {}),
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
  };
}

export function isChallengePromptActive(prompt: ChallengePrompt, now = new Date()): boolean {
  const expiresAt = Date.parse(prompt.expiresAt);
  return !prompt.completed && Number.isFinite(expiresAt) && expiresAt > now.getTime();
}

export async function sha256Blob(blob: Blob): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Browser cryptographic hashing is unavailable.");
  }
  let bytes: ArrayBuffer;
  if (typeof blob.arrayBuffer === "function") {
    bytes = await blob.arrayBuffer();
  } else {
    bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("Could not read capture bytes."));
      reader.readAsArrayBuffer(blob);
    });
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function buildChallengeCaptureMetadata(
  prompt: ChallengePrompt,
  blob: Blob,
  sha256: string,
  recordedDurationSec: number,
  recordedAt = new Date(),
  assessment?: ChallengeAssessmentResult,
): ChallengeCaptureMetadata {
  if (!Number.isFinite(recordedDurationSec) || recordedDurationSec < 0) {
    throw new Error("Recorded challenge duration must be a finite non-negative value.");
  }
  const promptKind = classifyChallengePrompt(prompt.promptKind, prompt.instruction);
  const resolvedAssessment = assessment ?? createNotPerformedAssessment(promptKind);

  return {
    schemaVersion: "meetshield-challenge-v1",
    challengeId: prompt.id,
    nonce: prompt.nonce,
    caseId: prompt.caseId ?? null,
    sessionId: prompt.sessionId ?? null,
    prompt: prompt.instruction,
    promptKind,
    createdAt: prompt.createdAt,
    expiresAt: prompt.expiresAt,
    recordedAt: recordedAt.toISOString(),
    durationSec: prompt.durationSec,
    requestedDurationSec: prompt.durationSec,
    recordedDurationSec,
    recordedDurationBasis: "BROWSER_MONOTONIC_CAPTURE_INTERVAL",
    actionVerificationStatus: resolvedAssessment.status,
    actionAssessmentReason: resolvedAssessment.reason,
    actionAssessmentSummary: resolvedAssessment.summary,
    replayProtected: true,
    mediaMimeType: blob.type || "application/octet-stream",
    mediaBytes: blob.size,
    sha256,
    storage: "SESSION_MEMORY_ONLY",
    interpretation: "NO_AUTHENTICITY_OR_IDENTITY_INFERENCE",
  };
}
