import type { ForensicProgressStage } from "@/lib/forensic-engine";
import "./StageLoader.css";

const STEPS = [
  { name: "Upload", title: "Preparing local clip", fx: "up" },
  { name: "Quality check", title: "Checking clip quality", fx: "quality" },
  { name: "Streams", title: "Checking audio & video cues", fx: "av" },
  { name: "Pulse", title: "Experimental optical signal", fx: "pulse" },
  { name: "Fusion", title: "Combining the evidence", fx: "fusion" },
] as const;

const LEGACY_STATUS_TO_STEP: Record<string, number> = {
  RECEIVED: 0,
  VALIDATING: 0,
  PREPROCESSING: 0,
  QUALITY_CHECK: 1,
  AV_ANALYSIS: 2,
  RPPG_ANALYSIS: 3,
  FUSION: 4,
  REPORTING: 4,
};

const FORENSIC_STAGE_TO_STEP: Record<ForensicProgressStage, number> = {
  INSPECTING_FILE: 0,
  CHECKING_MEDIA_LIMITS: 0,
  DECODING_MEDIA: 0,
  QUALITY_ASSESSMENT: 1,
  FACE_QUALITY_ASSESSMENT: 1,
  EVIDENCE_MAPPING: 2,
  RPPG_ACQUISITION: 3,
  RPPG_PROCESSING: 3,
  FINALIZING: 4,
};

const many = (n: number) => Array.from({ length: n }, (_, i) => i);

// eslint-disable-next-line react-refresh/only-export-components
export function mapForensicStageToLoaderStep(stage: ForensicProgressStage): number {
  return FORENSIC_STAGE_TO_STEP[stage] ?? 0;
}

export function StageLoader({
  stage,
  status = "RECEIVED",
  labelOverride,
}: {
  stage?: ForensicProgressStage;
  status?: string;
  labelOverride?: string;
}) {
  const at = stage ? mapForensicStageToLoaderStep(stage) : (LEGACY_STATUS_TO_STEP[status] ?? 0);
  const current = STEPS[at] ?? STEPS[0];
  const { title, fx } = current;
  const displayTitle = labelOverride || title;

  return (
    <div className={`sl sl-${fx}`} data-stage-fx={fx}>
      <div className="sl-scene" aria-hidden="true">
        <div className="sl-ring" />
        <div className="sl-ring sl-ring2" />
        <div className="sl-body" key={fx}>
          <img className="sl-back" src="/meetshield-logo.png" alt="" />
          <img src="/meetshield-logo.png" alt="" />
          {fx === "quality" && (
            <>
              <div className="sl-frame" />
              <div className="sl-plane" />
            </>
          )}
          {fx === "up" &&
            many(14).map((i) => (
              <i
                key={i}
                className="sl-dot"
                style={{
                  left: `${8 + ((i * 37) % 85)}%`,
                  animationDelay: `${-i * 0.17}s`,
                }}
              />
            ))}
          {fx === "av" && (
            <div className="sl-eq">
              {many(24).map((i) => (
                <b key={i} style={{ animationDelay: `${-(i % 7) * 0.13}s` }} />
              ))}
            </div>
          )}
          {fx === "pulse" && (
            <svg className="sl-ecg" viewBox="0 0 300 60">
              <path pathLength={100} d="M0 30H90L105 14L122 52L140 4L156 40L168 30H300" />
            </svg>
          )}
          {fx === "fusion" && (
            <>
              <span className="sl-orb" />
              <span className="sl-orb sl-orb2" />
              <span className="sl-core" />
            </>
          )}
        </div>
      </div>
      <p className="sl-title" role="status" aria-live="polite">
        {displayTitle}
      </p>
      <ol className="sl-steps" aria-label="Analysis stages">
        {STEPS.map((step, index) => (
          <li
            key={step.name}
            className={index === at ? "on" : index < at ? "done" : ""}
            aria-current={index === at ? "step" : undefined}
          >
            {step.name}
          </li>
        ))}
      </ol>
    </div>
  );
}

export default StageLoader;
