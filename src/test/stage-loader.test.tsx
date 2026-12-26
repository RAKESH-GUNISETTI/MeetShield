import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { StageLoader, mapForensicStageToLoaderStep } from "@/components/StageLoader";

afterEach(() => {
  cleanup();
});

describe("StageLoader", () => {
  it("maps every ForensicProgressStage to the expected visual step", () => {
    expect(mapForensicStageToLoaderStep("INSPECTING_FILE")).toBe(0);
    expect(mapForensicStageToLoaderStep("CHECKING_MEDIA_LIMITS")).toBe(0);
    expect(mapForensicStageToLoaderStep("DECODING_MEDIA")).toBe(0);
    expect(mapForensicStageToLoaderStep("QUALITY_ASSESSMENT")).toBe(1);
    expect(mapForensicStageToLoaderStep("FACE_QUALITY_ASSESSMENT")).toBe(1);
    expect(mapForensicStageToLoaderStep("EVIDENCE_MAPPING")).toBe(2);
    expect(mapForensicStageToLoaderStep("RPPG_ACQUISITION")).toBe(3);
    expect(mapForensicStageToLoaderStep("RPPG_PROCESSING")).toBe(3);
    expect(mapForensicStageToLoaderStep("FINALIZING")).toBe(4);
  });

  it("renders the transparent 3D logo and accessible active stage pill", () => {
    render(<StageLoader stage="QUALITY_ASSESSMENT" />);

    expect(screen.getByRole("status")).toHaveTextContent("Checking clip quality");
    const active = screen.getByText("Quality check");
    expect(active).toHaveAttribute("aria-current", "step");
    expect(active.className).toContain("on");
    expect(screen.getByText("Upload").className).toContain("done");

    const imgs = document.querySelectorAll("img");
    expect(imgs.length).toBe(2);
    for (const img of imgs) {
      expect(img.getAttribute("src")).toBe("/meetshield-logo.png");
    }
  });

  it("supports truthful experimental pulse and fusion stage labels without claiming unvalidated AV sync", () => {
    const { rerender } = render(<StageLoader stage="EVIDENCE_MAPPING" />);
    expect(screen.getByRole("status")).toHaveTextContent("Checking audio & video cues");
    expect(screen.queryByText(/lips/i)).not.toBeInTheDocument();

    rerender(<StageLoader stage="RPPG_PROCESSING" />);
    expect(screen.getByRole("status")).toHaveTextContent("Experimental optical signal");

    rerender(<StageLoader stage="FINALIZING" />);
    expect(screen.getByRole("status")).toHaveTextContent("Combining the evidence");
  });
});
