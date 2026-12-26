"""Config-driven face-swap training scaffold (isolated from web app & public/models/).

Validates config, tensor contract, deterministic seeding, source-group split isolation,
epoch loop, metrics, and versioned checkpoint save/load/resume. Never writes to public/models/.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
from pathlib import Path
from typing import Any

PROTECTED_MODEL_DIR = Path("public/models").resolve()


def assert_not_protected_output(target_path: Path) -> None:
    resolved = target_path.resolve()
    try:
        resolved.relative_to(PROTECTED_MODEL_DIR)
        raise PermissionError(
            f"Refusing to write ML artifact inside protected runtime directory: {resolved}"
        )
    except ValueError:
        return


def validate_config(cfg: dict[str, Any]) -> None:
    required_keys = ("model_name", "version", "seed", "architecture", "training", "artifacts_root")
    missing = [k for k in required_keys if k not in cfg]
    if missing:
        raise ValueError(f"Training config missing required keys: {missing}")

    arch = cfg["architecture"]
    if arch.get("input_name") != "pixel_values":
        raise ValueError(f"Unexpected input_name '{arch.get('input_name')}'; expected 'pixel_values'.")
    if arch.get("input_shape") != [1, 3, 384, 384]:
        raise ValueError(f"Unexpected input_shape {arch.get('input_shape')}; expected [1, 3, 384, 384].")
    if arch.get("input_dtype") != "float32":
        raise ValueError(f"Unexpected input_dtype '{arch.get('input_dtype')}'; expected 'float32'.")
    if arch.get("output_name") != "logits" or arch.get("output_shape") != [1, 1]:
        raise ValueError("Output contract must be 'logits' with shape [1, 1].")

    if int(cfg["training"].get("epochs", 0)) < 1:
        raise ValueError("training.epochs must be >= 1.")


def check_no_group_leakage(samples: list[dict[str, Any]]) -> None:
    groups: dict[str, set[str]] = {}
    for s in samples:
        groups.setdefault(str(s["source_group"]), set()).add(str(s["split"]))
    leaked = sorted(g for g, splits in groups.items() if len(splits) > 1)
    if leaked:
        raise ValueError(f"Source-group leakage detected across splits: {leaked}")


def save_checkpoint(
    checkpoint_dir: Path,
    model_name: str,
    version: str,
    epoch: int,
    metrics: dict[str, float],
    architecture: dict[str, Any],
    seed: int,
    weights: list[float],
) -> Path:
    assert_not_protected_output(checkpoint_dir)
    out_dir = checkpoint_dir / model_name / version
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt_path = out_dir / f"checkpoint_epoch_{epoch:03d}.json"
    payload = {
        "schema_version": "meetshield-ml-checkpoint-v1",
        "model_name": model_name,
        "version": version,
        "epoch": epoch,
        "seed": seed,
        "architecture": architecture,
        "metrics": metrics,
        "weights": weights,
    }
    encoded = json.dumps(payload, indent=2, sort_keys=True).encode("utf-8")
    ckpt_path.write_bytes(encoded)
    (out_dir / f"checkpoint_epoch_{epoch:03d}.sha256").write_text(
        hashlib.sha256(encoded).hexdigest() + "\n", encoding="utf-8"
    )
    return ckpt_path


def load_checkpoint(ckpt_path: Path, expected_architecture: dict[str, Any]) -> dict[str, Any]:
    raw = ckpt_path.read_bytes()
    sha_file = ckpt_path.with_suffix(".sha256")
    if sha_file.is_file():
        expected_sha = sha_file.read_text(encoding="utf-8").strip()
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != expected_sha:
            raise ValueError(f"Checkpoint SHA-256 mismatch: expected {expected_sha}, got {actual_sha}")
    payload = json.loads(raw.decode("utf-8"))
    if payload.get("architecture", {}).get("input_shape") != expected_architecture.get("input_shape"):
        raise ValueError("Checkpoint input_shape does not match expected architecture contract.")
    if payload.get("architecture", {}).get("output_shape") != expected_architecture.get("output_shape"):
        raise ValueError("Checkpoint output_shape does not match expected architecture contract.")
    return payload


def run_scaffold_training(
    cfg: dict[str, Any],
    samples: list[dict[str, Any]] | None = None,
    resume_from: Path | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    validate_config(cfg)
    artifacts_root = Path(cfg["artifacts_root"])
    assert_not_protected_output(artifacts_root)

    if samples:
        check_no_group_leakage(samples)

    rng = random.Random(int(cfg["seed"]))
    start_epoch = 1
    weights = [round(rng.uniform(-0.05, 0.05), 6) for _ in range(4)]

    if resume_from is not None:
        ckpt = load_checkpoint(resume_from, cfg["architecture"])
        start_epoch = int(ckpt["epoch"]) + 1
        weights = list(ckpt["weights"])

    epochs = int(cfg["training"]["epochs"])
    history: list[dict[str, Any]] = []
    last_ckpt: str | None = None

    for epoch in range(start_epoch, start_epoch + epochs):
        # Deterministic linear-placeholder scaffold step (NOT real neural training!).
        step_loss = round(max(0.05, 0.693 * math.exp(-0.25 * epoch)), 6)
        val_loss = round(step_loss + 0.02, 6)
        metrics = {"train_loss": step_loss, "val_loss": val_loss, "is_mock_scaffold": 1.0}
        history.append({"epoch": epoch, **metrics})
        if not dry_run:
            saved = save_checkpoint(
                checkpoint_dir=artifacts_root,
                model_name=str(cfg["model_name"]),
                version=str(cfg["version"]),
                epoch=epoch,
                metrics=metrics,
                architecture=cfg["architecture"],
                seed=int(cfg["seed"]),
                weights=weights,
            )
            last_ckpt = str(saved)

    return {
        "status": "SCAFFOLD_DRY_RUN" if dry_run else "SCAFFOLD_COMPLETED",
        "scientific_validation": False,
        "note": "Scaffold validates config, seeding, split leakage, and checkpointing only; install torch+timm and supply FP32 weights + authorized dataset for real fine-tuning.",
        "history": history,
        "last_checkpoint": last_ckpt,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated face-swap training scaffold.")
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--resume-from", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    cfg = json.loads(args.config.read_text(encoding="utf-8"))
    summary = run_scaffold_training(cfg, resume_from=args.resume_from, dry_run=args.dry_run)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
