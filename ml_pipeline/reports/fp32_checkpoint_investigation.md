# FP32 Checkpoint Provenance & Compatibility Investigation

## Status: `BLOCKED_ON_EXTERNAL_WEIGHTS_AND_DATASET`

No external FP32 checkpoint was downloaded or fine-tuned during this iteration, and FaceForensics++ / ASVspoof remain explicitly deferred.

## Why `public/models/community-forensics-vit-int8.onnx` Cannot Be Directly Fine-Tuned

- The bundled ONNX graph is **INT8 dynamic quantized** (`23,028,026` B) for browser-local inference via `onnxruntime-web/wasm`.
- INT8 quantized weights lack trainable FP32 master parameters and autograd metadata; backpropagating through quantized ONNX operators is unsupported.
- Prior zero-shot evaluation on `celeb_test` (`n=160`) showed raw `mean_3frames` AUC `0.4795` (FNR `0.9625`), reflecting a **domain mismatch**: the model was trained primarily on broad AI-generated imagery (Community Forensics / CVPR 2025), whereas face-swap deepfake videos exhibit localized boundary/blending artifacts on real video backgrounds.

## Verified Upstream FP32 Source

- **Model family:** `ViT-Small patch16 384` (`timm` compatible)
- **Upstream GitHub:** `https://github.com/JeongsooP/Community-Forensics`
- **Hugging Face repo:** `https://huggingface.co/buildborderless/CommunityForensics-DeepfakeDet-ViT`
- **Paper:** `arXiv:2411.04125` (CVPR 2025)
- **License:** MIT (per `public/models/LICENSE-COMMUNITY-FORENSICS.txt`; re-verify the license card of any newly retrieved FP32 checkpoint before redistribution).

## Exact Integration Checklist (When User Supplies FP32 Weights + Authorized FaceForensics++)

1. Place the FP32 PyTorch checkpoint locally outside `public/models/` and verify its SHA-256 and MIT license.
2. Validate local FaceForensics++ directory structure and source-group split integrity using `ml_pipeline/datasets/ffpp/validator.py`.
3. Extract deterministic face-ROI crops shared identically between training and validation using `ml_pipeline/preprocessing/face_roi.py` (fixed margin, `440` resize, `384×384` crop, CLIP mean/std).
4. Fine-tune using `ml_pipeline/training/face_swap/train.py` with source-identity/video-level grouping (no frame leakage between train/val/test).
5. Export strictly to `ml_pipeline/artifacts/<model_name>/<version>/` and run `ml_pipeline/scripts/export_and_parity.py` verifying:
   - input `pixel_values` `[1, 3, 384, 384]` `float32`
   - output `logits` `[1, 1]` `float32`
   - `max_abs_diff <= 1e-3`, `mean_abs_diff <= 1e-4`
6. Quantize (if required for browser size budgets) and re-run parity checks before any explicit, separately approved promotion into `public/models/`.
