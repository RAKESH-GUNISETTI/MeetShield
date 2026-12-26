import { describe, expect, it } from "vitest";

import { convertLibavFrameToRgba } from "@/lib/forensic/software-video-decoder";

const PIX_FMTS = {
  yuv420p: 0,
  yuvj420p: 12,
  yuv422p: 4,
  yuv444p: 5,
  nv12: 23,
};

describe("software-video-decoder YUV->RGBA conversion", () => {
  it("converts padded YUV420P frames honoring per-plane offset and stride", () => {
    // 2x2 frame with stride padding (yStride=4, uvStride=2)
    const data = new Uint8Array([
      // Y plane (offset 0, stride 4)
      235, 235, 0, 0, 16, 16, 0, 0,
      // U plane (offset 8, stride 2)
      128, 0,
      // V plane (offset 10, stride 2)
      128, 0,
    ]);
    const rgba = convertLibavFrameToRgba(
      {
        data,
        layout: [
          { offset: 0, stride: 4 },
          { offset: 8, stride: 2 },
          { offset: 10, stride: 2 },
        ],
        width: 2,
        height: 2,
        format: PIX_FMTS.yuv420p,
      },
      PIX_FMTS,
    );

    // Top row: TV-range white (Y=235, U=128, V=128) -> ~255,255,255,255
    expect(rgba[0]).toBeGreaterThanOrEqual(254);
    expect(rgba[1]).toBeGreaterThanOrEqual(254);
    expect(rgba[2]).toBeGreaterThanOrEqual(254);
    expect(rgba[3]).toBe(255);
    // Bottom row: TV-range black (Y=16, U=128, V=128) -> 0,0,0,255
    expect(rgba[8]).toBe(0);
    expect(rgba[9]).toBe(0);
    expect(rgba[10]).toBe(0);
    expect(rgba[11]).toBe(255);
  });

  it("converts full-range YUVJ420P neutral gray accurately", () => {
    const data = new Uint8Array([128, 128, 128, 128, 128, 128]);
    const rgba = convertLibavFrameToRgba(
      {
        data,
        width: 2,
        height: 2,
        format: PIX_FMTS.yuvj420p,
      },
      PIX_FMTS,
    );
    expect(Array.from(rgba.slice(0, 4))).toEqual([128, 128, 128, 255]);
  });

  it("converts NV12 interleaved chroma planes", () => {
    const data = new Uint8Array([126, 126, 126, 126, 128, 128]);
    const rgba = convertLibavFrameToRgba(
      {
        data,
        layout: [
          { offset: 0, stride: 2 },
          { offset: 4, stride: 2 },
        ],
        width: 2,
        height: 2,
        format: PIX_FMTS.nv12,
      },
      PIX_FMTS,
    );
    expect(rgba[0]).toBeGreaterThanOrEqual(126);
    expect(rgba[0]).toBeLessThanOrEqual(130);
    expect(rgba[3]).toBe(255);
  });

  it("rejects unsupported pixel formats explicitly", () => {
    expect(() =>
      convertLibavFrameToRgba(
        {
          data: new Uint8Array(16),
          width: 2,
          height: 2,
          format: 999,
        },
        PIX_FMTS,
      ),
    ).toThrow("Unsupported software-decoded pixel format (999).");
  });
});
