# MeetShield Research, Datasets & Scientific Evaluation

This directory holds reproducible dataset validation, offline evaluation, and calibration scripts. Large raw datasets and derived manifests are excluded from Git (`.gitignore`: `datasets/`, `research/data/derived/`).

## Supplied Local Datasets (`./datasets/`, untouched original media)

1. **Celeb-DF v2** (`datasets/Celeb-real/`, `datasets/Celeb-synthesis/`, `datasets/YouTube-real/`, `datasets/List_of_testing_videos.txt`)
   - 590 `Celeb-real`, 300 `YouTube-real`, 5,639 `Celeb-synthesis` MP4 videos (6,529 total, **video-only `mpeg4`, no audio track**).
   - Official held-out test list (`List_of_testing_videos.txt`): 518 videos (`178` REAL, `340` FAKE).
   - **Important leakage note:** The official Celeb-DF v2 test list shares actor IDs with the non-test pool across the ~59 celebrity identities. MeetShield tracks exact actor-ID overlap alongside strict **0 video-path / 0 SHA-256 overlap** and pairs it with SDFVD as an external zero-shot actor-disjoint test set.
2. **SDFVD** (`datasets/SDFVD/videos_real/`, `datasets/SDFVD/videos_fake/`)
   - 53 REAL + 53 FAKE = 106 MP4 videos (**video-only `mpeg4`, no audio track**).
   - Used strictly as an **external, unseen, actor-disjoint zero-shot test dataset** (0 SHA-256 overlap with Celeb-DF v2).

## FaceForensics++ Download Script Review

The user-provided `ondyari/FaceForensics` download script requires:

- Manual acceptance of the FaceForensics++ Terms of Use (interactive prompt, EU/EU2/CA academic release).
- Python package `tqdm` (not installed in the base Python 3.12 environment).
- Corrections for Python 3 mixed tab/space indentation, plaintext `http://` URLs without SHA-256 verification, double slashes, and `reporthook` divide-by-zero edge cases.
- **Status:** Reviewed and **not executed** until Terms of Use approval and explicit download authorization are confirmed.

## Is the Deployed ONNX Model Trainable?

**No.** `public/models/community-forensics-vit-int8.onnx` (`22.0 MB`, MIT) is an INT8 dynamic-quantized **inference-only** ONNX export. Fine-tuning its ViT-Small backbone requires the original **float32 PyTorch checkpoint** from upstream `JeongsooP/Community-Forensics`.

Without the float32 backbone checkpoint, post-hoc **Platt scaling (1D logistic calibration)** and a **4-feature regularized logistic meta-scorer** (`meanLogit`, `minLogit`, `maxLogit`, `stdLogit` — zero identity features) are trained strictly on the Celeb-DF v2 calibration split and evaluated on untouched held-out test splits.

## Reproducible Commands

```powershell
# 1. Build full SHA-256 manifests & leakage checks (writes research/data/derived/, gitignored)
node research/src/build_supplied_manifests.mjs

# 2. Validate any custom JSONL manifest for leakage & duplicate hashes
node research/src/prepare_dataset_manifest.mjs `
  --manifest research/data/derived/sdfvd_manifest.jsonl `
  --media-root datasets

# 3. Run multi-frame aggregation, Platt/meta4 calibration, threshold tuning & compression robustness
node research/src/eval_celebdf_sdfvd.mjs
```

Generated summary artifacts:

- `research/results/celebdf-sdfvd-eval-2026-12-24.json`
- `research/results/vit-calibration-profile-eval-2026-12-24.json`

## Measured Results Summary (2026-12-24, `seed=20261224`, 1,428 frames scored, `763.7 ms/frame` CPU WASM)

| Split / Condition                | Metric Set                             | ROC-AUC (95% CI)       | Acc    | Recall | FNR    | FPR    | Brier  | ECE-10 |
| -------------------------------- | -------------------------------------- | ---------------------- | ------ | ------ | ------ | ------ | ------ | ------ |
| `celeb_test` (`n=160`)           | Raw `mean_3frames` @ `0.50`            | 0.4795 (0.3941–0.5716) | 0.4938 | 0.0375 | 0.9625 | 0.0500 | 0.4548 | 0.4498 |
| `celeb_test` (`n=160`)           | Platt (fit on `celeb_calib`) @ `0.485` | 0.4908                 | 0.5125 | 0.6000 | 0.4000 | 0.5750 | 0.2665 | 0.0944 |
| `sdfvd_all` (`n=106`, zero-shot) | Raw `mean_3frames` @ `0.50`            | 0.7497 (0.6498–0.8371) | 0.6226 | 0.2830 | 0.7170 | 0.0377 | 0.2894 | 0.2792 |
| `sdfvd_all` (`n=106`, zero-shot) | Raw @ Youden `0.11`                    | 0.7497                 | 0.6981 | 0.6604 | 0.3396 | 0.2642 | 0.2894 | 0.2792 |
| `sdfvd_all` (`n=106`, zero-shot) | Platt (fit on `celeb_calib`) @ `0.485` | 0.7287                 | 0.6038 | 0.8679 | 0.1321 | 0.6604 | 0.2204 | 0.1009 |

- **Integration decision:** Experimental calibration profile is **not** auto-activated in production because full-frame `community-forensics-vit-int8.onnx` ranks near chance on Celeb-DF v2 (`ROC-AUC = 0.4795`). Improving real-world face-swap accuracy requires face-ROI cropping plus fine-tuning from the upstream float32 PyTorch checkpoint.

## Scientific & Privacy Boundaries

- Celeb-DF v2 and SDFVD contain **no audio tracks**, so `public/models/aasist.onnx` audio spoof screening is **not evaluable** on these datasets.
- No identity recognition, face embeddings, person matching, speaker recognition, or voiceprints are used.
- All outputs are experimental screening indicators, **not** proof of authenticity, fraud, or manipulation. Human review remains authoritative.
