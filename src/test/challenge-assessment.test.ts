import { describe, expect, it } from "vitest";

import {
  assessHeadTurnYawSeries,
  classifyChallengePrompt,
  createNotPerformedAssessment,
  createUnsupportedSpeechAssessment,
  type YawObservationSample,
} from "@/lib/challenge-assessment";

function sample(
  timestampSec: number,
  horizontalYawProxy: number | null,
  overrides: Partial<YawObservationSample> = {},
): YawObservationSample {
  return {
    timestampSec,
    status: "FACE_AVAILABLE",
    detectedFaceCount: 1,
    landmarkCoverage: 0.98,
    horizontalYawProxy,
    ...overrides,
  };
}

describe("FR-13 local challenge-response assessment", () => {
  it("classifies English and Spanish prompts accurately", () => {
    expect(
      classifyChallengePrompt(undefined, "Turn slowly toward the left, then toward the right."),
    ).toBe("HEAD_TURN_LEFT_RIGHT");
    expect(
      classifyChallengePrompt(
        undefined,
        "Gira lentamente hacia la izquierda y luego hacia la derecha.",
      ),
    ).toBe("HEAD_TURN_LEFT_RIGHT");
    expect(
      classifyChallengePrompt(
        undefined,
        "Count aloud from one through five while facing the camera.",
      ),
    ).toBe("COUNT_ALOUD");
    expect(
      classifyChallengePrompt(
        undefined,
        'Face the camera and state: "MeetShield local verification response."',
      ),
    ).toBe("SPOKEN_PHRASE");
  });

  it("marks clear sequential opposite head-turn motion as RESPONSE_CONSISTENT", () => {
    const result = assessHeadTurnYawSeries([
      sample(0.5, 0.01),
      sample(1.5, -0.22),
      sample(2.5, -0.18),
      sample(3.5, 0.0),
      sample(4.5, 0.21),
      sample(5.5, 0.19),
    ]);
    expect(result.status).toBe("RESPONSE_CONSISTENT");
    expect(result.summary.leftExcursionObserved).toBe(true);
    expect(result.summary.rightExcursionObserved).toBe(true);
    expect(result.summary.orderedLeftThenRightObserved).toBe(true);
    expect(result.reason).toContain("does not prove identity, liveness, or authenticity");
  });

  it("marks steady neutral face without head turns as ACTION_NOT_OBSERVED", () => {
    const result = assessHeadTurnYawSeries([
      sample(0.5, 0.01),
      sample(1.5, 0.02),
      sample(2.5, -0.01),
      sample(3.5, 0.0),
      sample(4.5, 0.01),
      sample(5.5, -0.02),
    ]);
    expect(result.status).toBe("ACTION_NOT_OBSERVED");
    expect(result.summary.leftExcursionObserved).toBe(false);
    expect(result.summary.rightExcursionObserved).toBe(false);
  });

  it("marks single-direction turn without opposite excursion as ACTION_NOT_OBSERVED", () => {
    const result = assessHeadTurnYawSeries([
      sample(0.5, 0.0),
      sample(1.5, 0.01),
      sample(2.5, -0.24),
      sample(3.5, -0.21),
      sample(4.5, 0.02),
      sample(5.5, 0.0),
    ]);
    expect(result.status).toBe("ACTION_NOT_OBSERVED");
  });

  it("marks small ambiguous motion below threshold as INCONCLUSIVE", () => {
    const result = assessHeadTurnYawSeries([
      sample(0.5, 0.0),
      sample(1.5, -0.1),
      sample(2.5, -0.09),
      sample(3.5, 0.0),
      sample(4.5, 0.09),
      sample(5.5, 0.0),
    ]);
    expect(result.status).toBe("INCONCLUSIVE");
  });

  it("returns INCONCLUSIVE when multiple faces appear", () => {
    const result = assessHeadTurnYawSeries([
      sample(0.5, 0.0),
      sample(1.5, -0.2),
      sample(2.5, null, { status: "MULTIPLE_FACES", detectedFaceCount: 2 }),
      sample(3.5, 0.0),
      sample(4.5, 0.2),
      sample(5.5, 0.0),
    ]);
    expect(result.status).toBe("INCONCLUSIVE");
    expect(result.summary.multipleFaceSamples).toBe(1);
  });

  it("returns INCONCLUSIVE on low sample count, poor coverage, or large timestamp gaps", () => {
    expect(assessHeadTurnYawSeries([sample(0.5, 0.0), sample(1.5, -0.2)]).status).toBe(
      "INCONCLUSIVE",
    );

    expect(
      assessHeadTurnYawSeries([
        sample(0.5, 0.0),
        sample(1.5, null, { status: "NO_FACE", detectedFaceCount: 0, landmarkCoverage: null }),
        sample(2.5, null, { status: "NO_FACE", detectedFaceCount: 0, landmarkCoverage: null }),
        sample(3.5, null, { status: "NO_FACE", detectedFaceCount: 0, landmarkCoverage: null }),
        sample(4.5, 0.2),
        sample(5.5, 0.0),
      ]).status,
    ).toBe("INCONCLUSIVE");

    expect(
      assessHeadTurnYawSeries([
        sample(0.5, 0.0),
        sample(1.5, -0.2),
        sample(7.0, 0.0),
        sample(8.0, 0.2),
        sample(9.0, 0.0),
        sample(10.0, 0.0),
      ]).status,
    ).toBe("INCONCLUSIVE");
  });

  it("explicitly marks spoken prompts as UNSUPPORTED_ACTION without fabricating verification", () => {
    const phrase = createUnsupportedSpeechAssessment("SPOKEN_PHRASE");
    const count = createUnsupportedSpeechAssessment("COUNT_ALOUD");
    expect(phrase.status).toBe("UNSUPPORTED_ACTION");
    expect(count.status).toBe("UNSUPPORTED_ACTION");
    expect(phrase.reason).toContain("no validated browser-local speech recognition model");
    expect(createNotPerformedAssessment("HEAD_TURN_LEFT_RIGHT").status).toBe("NOT_PERFORMED");
  });
});
