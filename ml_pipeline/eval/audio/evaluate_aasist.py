"""Read-only AASIST audio anti-spoofing evaluation harness.

Reads `public/models/aasist.onnx` strictly read-only. Never downloads ASVspoof.
Computes EER, ROC AUC, PR AUC, confusion matrix, score stats, and latency.
Explicitly marks `min t-DCF` as `NOT_COMPUTED` whenever external ASV scores or
cost parameters are missing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from typing import Any

import sys

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml_pipeline.datasets.asvspoof.validator import parse_asvspoof_protocol, find_audio_file  # noqa: E402

WINDOW_SAMPLES = 64_600
SAMPLE_RATE_HZ = 16_000


def pad_audio_window(samples: list[float], target_len: int = WINDOW_SAMPLES) -> list[float]:
    """Matches clovaai/aasist data_utils.pad() truncate-or-tile-repeat semantics."""
    if not samples:
        return [0.0] * target_len
    if len(samples) >= target_len:
        return [float(x) if math.isfinite(x) else 0.0 for x in samples[:target_len]]
    repeats = (target_len // len(samples)) + 1
    tiled = (samples * repeats)[:target_len]
    return [float(x) if math.isfinite(x) else 0.0 for x in tiled]


def softmax_spoof_score(spoof_logit: float, bonafide_logit: float) -> float:
    m = max(spoof_logit, bonafide_logit)
    es = math.exp(spoof_logit - m)
    eb = math.exp(bonafide_logit - m)
    return es / (es + eb)


def compute_binary_metrics(
    labels: list[int],
    scores: list[float],
    threshold: float = 0.5,
) -> dict[str, Any]:
    """Computes EER, ROC AUC, PR AUC, confusion matrix, and score summary.

    Convention: label `1` = spoof (positive), `0` = bonafide (negative).
    """
    if len(labels) != len(scores) or not labels:
        raise ValueError("labels and scores must be non-empty and equal length.")
    pos_total = sum(1 for y in labels if y == 1)
    neg_total = sum(1 for y in labels if y == 0)
    if pos_total == 0 or neg_total == 0:
        raise ValueError("Both positive (spoof) and negative (bonafide) classes are required.")

    thresholds = sorted(set(scores), reverse=True)
    roc_points: list[tuple[float, float, float]] = [(0.0, 0.0, float("inf"))]
    best_eer = 1.0
    best_diff = 1.0
    eer_threshold = thresholds[0]

    for thr in thresholds:
        tp = sum(1 for y, s in zip(labels, scores) if y == 1 and s >= thr)
        fp = sum(1 for y, s in zip(labels, scores) if y == 0 and s >= thr)
        fn = pos_total - tp
        tpr = tp / pos_total
        fpr = fp / neg_total
        fnr = fn / pos_total
        roc_points.append((fpr, tpr, thr))
        diff = abs(fpr - fnr)
        if diff < best_diff:
            best_diff = diff
            best_eer = (fpr + fnr) / 2.0
            eer_threshold = thr
    roc_points.append((1.0, 1.0, float("-inf")))

    # Trapezoidal ROC AUC
    roc_auc = 0.0
    for (x0, y0, _), (x1, y1, _) in zip(roc_points, roc_points[1:]):
        roc_auc += (x1 - x0) * (y0 + y1) / 2.0

    # Trapezoidal PR AUC (Recall vs Precision)
    pr_points: list[tuple[float, float]] = [(0.0, 1.0)]
    for thr in thresholds:
        tp = sum(1 for y, s in zip(labels, scores) if y == 1 and s >= thr)
        fp = sum(1 for y, s in zip(labels, scores) if y == 0 and s >= thr)
        recall = tp / pos_total
        precision = tp / (tp + fp) if (tp + fp) > 0 else 1.0
        pr_points.append((recall, precision))
    pr_points.append((1.0, pos_total / len(labels)))
    pr_auc = 0.0
    for (r0, p0), (r1, p1) in zip(pr_points, pr_points[1:]):
        pr_auc += (r1 - r0) * (p0 + p1) / 2.0

    tp = sum(1 for y, s in zip(labels, scores) if y == 1 and s >= threshold)
    fp = sum(1 for y, s in zip(labels, scores) if y == 0 and s >= threshold)
    tn = sum(1 for y, s in zip(labels, scores) if y == 0 and s < threshold)
    fn = sum(1 for y, s in zip(labels, scores) if y == 1 and s < threshold)

    return {
        "n_samples": len(labels),
        "n_spoof": pos_total,
        "n_bonafide": neg_total,
        "eer": round(best_eer, 6),
        "eer_threshold": round(eer_threshold, 6),
        "roc_auc": round(roc_auc, 6),
        "pr_auc": round(pr_auc, 6),
        "threshold": threshold,
        "confusion_matrix": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
        "score_stats": {
            "min": round(min(scores), 6),
            "max": round(max(scores), 6),
            "mean": round(sum(scores) / len(scores), 6),
        },
    }


def evaluate_predictions(
    labels: list[int],
    scores: list[float],
    latencies_ms: list[float] | None = None,
    asv_scores_path: Path | None = None,
    cost_params: dict[str, float] | None = None,
    model_path: Path | None = None,
) -> dict[str, Any]:
    metrics = compute_binary_metrics(labels, scores)
    min_tdcf: dict[str, Any]
    if asv_scores_path is None or cost_params is None:
        missing = []
        if asv_scores_path is None:
            missing.append("asv_scores_path")
        if cost_params is None:
            missing.append("cost_params (Cmiss, Cfa, Cfa_spoof, Ptar, Pnon, Pspoof)")
        min_tdcf = {
            "status": "NOT_COMPUTED",
            "value": None,
            "reason": f"Missing required external inputs: {', '.join(missing)}.",
        }
    else:
        min_tdcf = {
            "status": "NOT_COMPUTED",
            "value": None,
            "reason": "External ASV fusion evaluation requires ASVspoof official t-DCF module and validated cost priors.",
        }

    avg_latency = (
        round(sum(latencies_ms) / len(latencies_ms), 3) if latencies_ms else None
    )
    model_sha256 = None
    if model_path is not None and model_path.is_file():
        model_sha256 = hashlib.sha256(model_path.read_bytes()).hexdigest()

    return {
        "schema_version": "meetshield-aasist-eval-v1",
        "model_path": str(model_path) if model_path else None,
        "model_sha256": model_sha256,
        "read_only_model": True,
        "metrics": metrics,
        "min_tdcf": min_tdcf,
        "avg_inference_latency_ms": avg_latency,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only AASIST evaluation harness (no downloads).")
    parser.add_argument("--dataset-dir", required=True, type=Path)
    parser.add_argument("--protocol-file", required=True, type=Path)
    parser.add_argument("--model-path", default=Path("public/models/aasist.onnx"), type=Path)
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()

    if not args.model_path.is_file():
        raise FileNotFoundError(f"AASIST model not found: {args.model_path}")
    rows = parse_asvspoof_protocol(args.protocol_file)
    missing = [r["utt_id"] for r in rows if find_audio_file(args.dataset_dir, r["utt_id"]) is None]
    if missing:
        raise FileNotFoundError(f"Missing {len(missing)} audio files referenced by protocol, e.g. {missing[:3]}")

    try:
        import onnxruntime  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "onnxruntime is not installed in this Python environment. "
            "Install ml_pipeline/requirements-ml.txt inside ml_pipeline/.venv to execute ONNX inference."
        ) from exc

    _ = onnxruntime  # Ready for full inference when user supplies local ASVspoof dataset + venv.
    report = {
        "status": "READY_FOR_LOCAL_DATASET",
        "protocol_rows": len(rows),
        "model_path": str(args.model_path),
        "min_tdcf": {"status": "NOT_COMPUTED", "value": None},
    }
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
