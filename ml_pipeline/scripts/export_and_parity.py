"""ONNX export contract verification & numerical parity harness.

Refuses to write inside `public/models/`. Fails hard when tensor names, shapes,
dtypes, or numerical parity exceed configured tolerances.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

PROTECTED_MODEL_DIR = Path("public/models").resolve()


def assert_not_protected_output(target_path: Path) -> None:
    resolved = target_path.resolve()
    try:
        resolved.relative_to(PROTECTED_MODEL_DIR)
        raise PermissionError(f"Refusing to overwrite protected runtime model directory: {resolved}")
    except ValueError:
        return


def validate_contract_metadata(
    meta: dict[str, Any],
    expected_input_name: str = "pixel_values",
    expected_input_shape: list[int] = [1, 3, 384, 384],
    expected_input_dtype: str = "float32",
    expected_output_name: str = "logits",
    expected_output_shape: list[int] = [1, 1],
) -> None:
    if meta.get("input_name") != expected_input_name:
        raise ValueError(f"Input name mismatch: {meta.get('input_name')} != {expected_input_name}")
    if meta.get("input_shape") != expected_input_shape:
        raise ValueError(f"Input shape mismatch: {meta.get('input_shape')} != {expected_input_shape}")
    if meta.get("input_dtype") != expected_input_dtype:
        raise ValueError(f"Input dtype mismatch: {meta.get('input_dtype')} != {expected_input_dtype}")
    if meta.get("output_name") != expected_output_name:
        raise ValueError(f"Output name mismatch: {meta.get('output_name')} != {expected_output_name}")
    if meta.get("output_shape") != expected_output_shape:
        raise ValueError(f"Output shape mismatch: {meta.get('output_shape')} != {expected_output_shape}")


def compute_numerical_parity(
    reference_outputs: list[float],
    exported_outputs: list[float],
    max_abs_tol: float = 1e-3,
    mean_abs_tol: float = 1e-4,
) -> dict[str, Any]:
    if len(reference_outputs) != len(exported_outputs) or not reference_outputs:
        raise ValueError("Reference and exported output lists must be non-empty and equal length.")
    diffs: list[float] = []
    for ref, exp in zip(reference_outputs, exported_outputs):
        if not (math.isfinite(ref) and math.isfinite(exp)):
            raise ValueError("Non-finite value encountered during numerical parity check.")
        diffs.append(abs(ref - exp))
    max_abs = max(diffs)
    mean_abs = sum(diffs) / len(diffs)
    passed = max_abs <= max_abs_tol and mean_abs <= mean_abs_tol
    report = {
        "sample_count": len(diffs),
        "max_abs_diff": round(max_abs, 8),
        "mean_abs_diff": round(mean_abs, 8),
        "max_abs_tol": max_abs_tol,
        "mean_abs_tol": mean_abs_tol,
        "passed": passed,
    }
    if not passed:
        raise AssertionError(
            f"Numerical parity tolerance breached: max_abs={max_abs:.6f} (tol {max_abs_tol}), "
            f"mean_abs={mean_abs:.6f} (tol {mean_abs_tol})"
        )
    return report


def export_mock_manifest(
    output_dir: Path,
    contract: dict[str, Any],
    reference_outputs: list[float],
    exported_outputs: list[float],
    max_abs_tol: float = 1e-3,
    mean_abs_tol: float = 1e-4,
) -> dict[str, Any]:
    assert_not_protected_output(output_dir)
    validate_contract_metadata(contract)
    parity = compute_numerical_parity(
        reference_outputs,
        exported_outputs,
        max_abs_tol=max_abs_tol,
        mean_abs_tol=mean_abs_tol,
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    report_path = output_dir / "parity_report.json"
    report = {
        "schema_version": "meetshield-onnx-parity-v1",
        "contract": contract,
        "parity": parity,
    }
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return {"report_path": str(report_path), **report}


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate ONNX export contract and numerical parity.")
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--contract-json", required=True, type=Path)
    parser.add_argument("--reference-json", required=True, type=Path)
    parser.add_argument("--exported-json", required=True, type=Path)
    parser.add_argument("--max-abs-tol", type=float, default=1e-3)
    parser.add_argument("--mean-abs-tol", type=float, default=1e-4)
    args = parser.parse_args()

    result = export_mock_manifest(
        output_dir=args.output_dir,
        contract=json.loads(args.contract_json.read_text(encoding="utf-8")),
        reference_outputs=json.loads(args.reference_json.read_text(encoding="utf-8")),
        exported_outputs=json.loads(args.exported_json.read_text(encoding="utf-8")),
        max_abs_tol=args.max_abs_tol,
        mean_abs_tol=args.mean_abs_tol,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
