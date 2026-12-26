"""Deterministic face-ROI preprocessing contract shared by training & validation.

Matches the runtime contract of `community-forensics-vit-int8.onnx`:
- Preprocessing version: `commfor-clip-resize440-crop384-nchw-v1`
- Color space: RGB, layout: NCHW, dtype: float32
- Shortest-edge resize: 440, center crop: 384x384
- CLIP normalization mean/std
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass
from typing import Any

CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)
PREPROCESSING_VERSION = "commfor-clip-resize440-crop384-nchw-v1"


@dataclass(frozen=True)
class FaceRoiConfig:
    version: str = PREPROCESSING_VERSION
    resize_short_edge: int = 440
    crop_size: int = 384
    face_roi_margin: float = 0.25
    channel_order: str = "NCHW"
    color_space: str = "RGB"
    dtype: str = "float32"
    clip_mean: tuple[float, float, float] = CLIP_MEAN
    clip_std: tuple[float, float, float] = CLIP_STD

    def to_json(self) -> str:
        return json.dumps(asdict(self), indent=2, sort_keys=True)


def compute_padded_face_box(
    frame_width: int,
    frame_height: int,
    bbox: tuple[float, float, float, float] | None,
    margin: float = 0.25,
) -> tuple[int, int, int, int]:
    """Computes a clamped square-friendly face ROI box `(x0, y0, x1, y1)`.

    Raises ValueError on missing/invalid/non-finite detections so bad boxes are
    never silently replaced with fabricated coordinates.
    """
    if frame_width <= 0 or frame_height <= 0:
        raise ValueError("Frame dimensions must be positive integers.")
    if bbox is None:
        raise ValueError("Missing face bounding box; caller must skip or mark UNAVAILABLE.")
    x, y, w, h = bbox
    if not all(math.isfinite(v) for v in (x, y, w, h)):
        raise ValueError("Face bounding box contains non-finite values.")
    if w <= 0 or h <= 0:
        raise ValueError("Face bounding box width and height must be strictly positive.")
    if not (0.0 <= margin <= 1.0):
        raise ValueError("Margin must lie within [0.0, 1.0].")

    cx = x + w / 2.0
    cy = y + h / 2.0
    side = max(w, h) * (1.0 + 2.0 * margin)
    x0 = max(0, int(math.floor(cx - side / 2.0)))
    y0 = max(0, int(math.floor(cy - side / 2.0)))
    x1 = min(frame_width, int(math.ceil(cx + side / 2.0)))
    y1 = min(frame_height, int(math.ceil(cy + side / 2.0)))

    if x1 <= x0 or y1 <= y0:
        raise ValueError("Clamped face ROI is empty.")
    return x0, y0, x1, y1


def resize_and_center_crop_rgb(
    rgb_hwc: list[list[list[int]]],
    cfg: FaceRoiConfig = FaceRoiConfig(),
) -> list[list[list[float]]]:
    """Pure-Python deterministic nearest-bilinear resize + center crop + CLIP NCHW tensor.

    Accepts RGB uint8-like nested list `[H][W][3]`, returns `[3][crop_size][crop_size]` float32 values.
    """
    src_h = len(rgb_hwc)
    if src_h == 0 or len(rgb_hwc[0]) == 0 or len(rgb_hwc[0][0]) != 3:
        raise ValueError("Input image must be non-empty [H][W][3] RGB.")
    src_w = len(rgb_hwc[0])

    short_edge = min(src_h, src_w)
    scale = cfg.resize_short_edge / float(short_edge)
    dst_h = max(cfg.crop_size, int(round(src_h * scale)))
    dst_w = max(cfg.crop_size, int(round(src_w * scale)))

    y_off = (dst_h - cfg.crop_size) // 2
    x_off = (dst_w - cfg.crop_size) // 2

    out: list[list[list[float]]] = [
        [[0.0 for _ in range(cfg.crop_size)] for _ in range(cfg.crop_size)]
        for _ in range(3)
    ]

    for cy in range(cfg.crop_size):
        sy = min(src_h - 1, max(0, int(((cy + y_off) / float(dst_h)) * src_h)))
        row = rgb_hwc[sy]
        for cx in range(cfg.crop_size):
            sx = min(src_w - 1, max(0, int(((cx + x_off) / float(dst_w)) * src_w)))
            r, g, b = row[sx]
            out[0][cy][cx] = round(((r / 255.0) - cfg.clip_mean[0]) / cfg.clip_std[0], 6)
            out[1][cy][cx] = round(((g / 255.0) - cfg.clip_mean[1]) / cfg.clip_std[1], 6)
            out[2][cy][cx] = round(((b / 255.0) - cfg.clip_mean[2]) / cfg.clip_std[2], 6)

    return out


def describe_tensor_contract(cfg: FaceRoiConfig = FaceRoiConfig()) -> dict[str, Any]:
    return {
        "name": "pixel_values",
        "shape": [1, 3, cfg.crop_size, cfg.crop_size],
        "dtype": cfg.dtype,
        "layout": cfg.channel_order,
        "color_space": cfg.color_space,
        "preprocessing_version": cfg.version,
    }
