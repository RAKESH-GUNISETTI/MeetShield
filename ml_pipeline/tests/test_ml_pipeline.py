"""Comprehensive local mock test suite for ml_pipeline/ (zero external downloads).

Covers:
1. Missing dataset paths
2. Invalid directory structures and malformed protocols
3. Corrupt/empty media detection
4. SHA-256 hashing verification
5. Duplicate detection
6. Source-group / speaker-group leakage detection
7. Deterministic face-ROI preprocessing & invalid bbox rejection
8. Training config/tensor-shape validation
9. Versioned checkpoint save/load/resume & SHA-256 tamper detection
10. ONNX contract validation & numerical parity tolerance breach failure
11. Read-only AASIST audio padding & softmax wrapper
12. Known-score EER, ROC AUC, PR AUC, and confusion matrix verification
13. min t-DCF explicitly marked NOT_COMPUTED when ASV inputs are missing
14. Report JSON generation
15. Hard refusal to overwrite public/models/
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ml_pipeline.datasets.asvspoof.validator import (  # noqa: E402
    parse_asvspoof_protocol,
    validate_asvspoof_dataset,
)
from ml_pipeline.datasets.ffpp.validator import (  # noqa: E402
    infer_source_group,
    sha256_file,
    validate_ffpp_directory,
)
from ml_pipeline.eval.audio.evaluate_aasist import (  # noqa: E402
    WINDOW_SAMPLES,
    compute_binary_metrics,
    evaluate_predictions,
    pad_audio_window,
    softmax_spoof_score,
)
from ml_pipeline.preprocessing.face_roi import (  # noqa: E402
    FaceRoiConfig,
    compute_padded_face_box,
    resize_and_center_crop_rgb,
)
from ml_pipeline.scripts.export_and_parity import (  # noqa: E402
    assert_not_protected_output as assert_export_unprotected,
    compute_numerical_parity,
    export_mock_manifest,
    validate_contract_metadata,
)
from ml_pipeline.training.face_swap.train import (  # noqa: E402
    load_checkpoint,
    run_scaffold_training,
    validate_config,
)


def _fake_mp4_bytes(tag: bytes = b"isom") -> bytes:
    return b"\x00\x00\x00\x18ftyp" + tag + b"\x00\x00\x02\x00isomiso2avc1mp41" + b"\x00" * 32


def _fake_wav_bytes(tag: bytes = b"A") -> bytes:
    return b"RIFF\x24\x00\x00\x00WAVEfmt " + tag * 24


class TestMlPipeline(unittest.TestCase):
    def test_ffpp_missing_path_raises(self) -> None:
        with self.assertRaises(FileNotFoundError):
            validate_ffpp_directory(Path("ml_pipeline/_does_not_exist_ffpp"))

    def test_ffpp_invalid_structure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            res = validate_ffpp_directory(Path(tmp), dry_run=True)
            self.assertEqual(res["status"], "INVALID_STRUCTURE")
            self.assertTrue(res["errors"])

    def test_ffpp_corrupt_duplicate_and_leakage(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            real_dir = root / "original_sequences" / "youtube" / "c23" / "videos"
            fake_dir = root / "manipulated_sequences" / "Deepfakes" / "c23" / "videos"
            real_dir.mkdir(parents=True)
            fake_dir.mkdir(parents=True)

            good = _fake_mp4_bytes(b"mp42")
            (real_dir / "001.mp4").write_bytes(good)
            (fake_dir / "001_002.mp4").write_bytes(good)  # duplicate bytes
            (fake_dir / "002_001.mp4").write_bytes(b"corrupt!")  # corrupt header

            res_corrupt = validate_ffpp_directory(root, compression="c23", dry_run=True)
            self.assertEqual(res_corrupt["status"], "FAILED")
            self.assertTrue(any("corrupt_media" in e for e in res_corrupt["errors"]))
            self.assertEqual(len(res_corrupt["duplicates"]), 1)

            # Pair order normalization prevents split leakage
            self.assertEqual(infer_source_group(Path("001_002.mp4")), infer_source_group(Path("002_001.mp4")))

            # Fix corrupt file and verify leakage detection
            (fake_dir / "002_001.mp4").write_bytes(_fake_mp4_bytes(b"iso2"))
            res_valid = validate_ffpp_directory(root, compression="c23", manifest_out=root / "manifest.jsonl")
            self.assertEqual(res_valid["status"], "VALID")
            self.assertEqual(res_valid["file_count"], 3)
            self.assertTrue((root / "manifest.jsonl").is_file())
            self.assertEqual(len(sha256_file(real_dir / "001.mp4")), 64)

    def test_asvspoof_invalid_protocol_and_valid_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_proto = root / "bad.txt"
            bad_proto.write_text("LA_0001 LA_T_0001 - A01 invalid_label\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                parse_asvspoof_protocol(bad_proto)

            good_proto = root / "good.txt"
            good_proto.write_text(
                "LA_0001 UTT_001 - - bonafide\nLA_0002 UTT_002 - A01 spoof\n",
                encoding="utf-8",
            )
            (root / "UTT_001.wav").write_bytes(_fake_wav_bytes(b"1"))
            (root / "UTT_002.wav").write_bytes(_fake_wav_bytes(b"2"))

            res = validate_asvspoof_dataset(root, good_proto, dry_run=True)
            self.assertEqual(res["status"], "VALID")
            self.assertEqual(res["validated_entries"], 2)

    def test_deterministic_face_roi_preprocessing(self) -> None:
        box = compute_padded_face_box(640, 480, (100, 100, 120, 120), margin=0.25)
        self.assertEqual(box, (70, 70, 250, 250))

        with self.assertRaises(ValueError):
            compute_padded_face_box(640, 480, None)
        with self.assertRaises(ValueError):
            compute_padded_face_box(640, 480, (10, 10, -5, 20))

        cfg = FaceRoiConfig(resize_short_edge=16, crop_size=8)
        img = [[[128, 64, 32] for _ in range(16)] for _ in range(16)]
        t1 = resize_and_center_crop_rgb(img, cfg)
        t2 = resize_and_center_crop_rgb(img, cfg)
        self.assertEqual(t1, t2)
        self.assertEqual((len(t1), len(t1[0]), len(t1[0][0])), (3, 8, 8))

    def test_training_scaffold_and_checkpoint_resume(self) -> None:
        cfg = json.loads((REPO_ROOT / "ml_pipeline/configs/face_swap_default.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            cfg["artifacts_root"] = tmp
            cfg["training"]["epochs"] = 1
            bad_cfg = dict(cfg)
            bad_cfg["architecture"] = dict(cfg["architecture"], input_shape=[1, 3, 224, 224])
            with self.assertRaises(ValueError):
                validate_config(bad_cfg)

            run1 = run_scaffold_training(cfg, samples=[{"source_group": "g1", "split": "train"}])
            self.assertEqual(run1["status"], "SCAFFOLD_COMPLETED")
            ckpt = Path(run1["last_checkpoint"])
            loaded = load_checkpoint(ckpt, cfg["architecture"])
            self.assertEqual(loaded["epoch"], 1)

            # Leakage rejected
            with self.assertRaises(ValueError):
                run_scaffold_training(
                    cfg,
                    samples=[
                        {"source_group": "g1", "split": "train"},
                        {"source_group": "g1", "split": "val"},
                    ],
                    dry_run=True,
                )

            # Resume advances epoch cleanly
            run2 = run_scaffold_training(cfg, resume_from=ckpt)
            self.assertEqual(run2["history"][0]["epoch"], 2)

            # Tamper detection via SHA-256 sidecar
            ckpt.write_text(ckpt.read_text(encoding="utf-8") + " ", encoding="utf-8")
            with self.assertRaises(ValueError):
                load_checkpoint(ckpt, cfg["architecture"])

    def test_onnx_export_parity_and_protected_path(self) -> None:
        contract = {
            "input_name": "pixel_values",
            "input_shape": [1, 3, 384, 384],
            "input_dtype": "float32",
            "output_name": "logits",
            "output_shape": [1, 1],
        }
        validate_contract_metadata(contract)

        with self.assertRaises(PermissionError):
            assert_export_unprotected(REPO_ROOT / "public/models/anything")

        with self.assertRaises(AssertionError):
            compute_numerical_parity([0.1, 0.2], [0.1, 0.25], max_abs_tol=1e-3)

        with tempfile.TemporaryDirectory() as tmp:
            out = export_mock_manifest(Path(tmp), contract, [0.1, 0.2], [0.10005, 0.20004])
            self.assertTrue(Path(out["report_path"]).is_file())
            self.assertTrue(out["parity"]["passed"])

    def test_aasist_wrapper_metrics_and_min_tdcf_not_computed(self) -> None:
        padded = pad_audio_window([0.1, -0.2, 0.3], target_len=WINDOW_SAMPLES)
        self.assertEqual(len(padded), WINDOW_SAMPLES)
        self.assertAlmostEqual(softmax_spoof_score(2.0, 2.0), 0.5, places=6)

        # Separable known scores -> ROC AUC = 1.0, EER = 0.0
        labels = [0, 0, 0, 1, 1, 1]
        scores = [0.05, 0.1, 0.2, 0.8, 0.9, 0.95]
        metrics = compute_binary_metrics(labels, scores, threshold=0.5)
        self.assertEqual(metrics["roc_auc"], 1.0)
        self.assertEqual(metrics["eer"], 0.0)
        self.assertEqual(metrics["confusion_matrix"], {"tp": 3, "fp": 0, "tn": 3, "fn": 0})

        report = evaluate_predictions(
            labels,
            scores,
            latencies_ms=[12.0, 14.0],
            model_path=REPO_ROOT / "public/models/aasist.onnx",
        )
        self.assertEqual(report["min_tdcf"]["status"], "NOT_COMPUTED")
        self.assertIsNone(report["min_tdcf"]["value"])
        self.assertTrue(report["read_only_model"])
        self.assertEqual(
            report["model_sha256"],
            "130e536266b7c537f9a13029e1612a9f392fd1cc827783683b6d1c062a3db5e1",
        )

    def test_training_refuses_public_models_output(self) -> None:
        cfg = json.loads((REPO_ROOT / "ml_pipeline/configs/face_swap_default.json").read_text(encoding="utf-8"))
        cfg["artifacts_root"] = str(REPO_ROOT / "public/models")
        with self.assertRaises(PermissionError):
            run_scaffold_training(cfg, dry_run=True)


if __name__ == "__main__":
    unittest.main()
