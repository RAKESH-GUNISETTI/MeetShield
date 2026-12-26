# Runtime Contract Baseline (`public/models/`)

Derived directly from repository source files on `2026-12-25`. Do **not** alter `public/models/` without a matching contract review and parity report.

## 1. Visual Deepfake Screening Model

- **Asset:** `public/models/community-forensics-vit-int8.onnx`
- **Model ID:** `community-forensics-vit-int8`
- **Upstream:** `https://huggingface.co/buildborderless/CommunityForensics-DeepfakeDet-ViT` / `https://github.com/JeongsooP/Community-Forensics` (`arXiv:2411.04125`, CVPR 2025)
- **License:** MIT (`public/models/LICENSE-COMMUNITY-FORENSICS.txt`)
- **Size / SHA-256:** `23,028,026` bytes / `968f113f1107d58bfc73444b6e87020e2d541780ad43b7a1ac3e3b18b86c2bbd`
- **Architecture:** ViT-Small `patch16` `384×384`, **INT8 dynamic quantized ONNX (inference-only — cannot be directly fine-tuned)**.
- **Input tensor:** `pixel_values`, shape `[1, 3, 384, 384]`, dtype `float32`, layout `NCHW`, color space `RGB`.
- **Preprocessing version:** `commfor-clip-resize440-crop384-nchw-v1`
  - Shortest edge resized to `440`, center-cropped to `384 × 384`.
  - Pixel scaling `x / 255.0`.
  - CLIP normalization:
    - Mean: `[0.48145466, 0.4578275, 0.40821073]`
    - Std: `[0.26862954, 0.26130258, 0.27577711]`
- **Output tensor:** `logits`, shape `[1, 1]`, dtype `float32` — single uncalibrated synthetic logit.
- **Browser score conversion:** `sigmoid(rawLogit) = 1 / (1 + exp(-rawLogit))`.

## 2. Audio Spoof Screening Model

- **Asset:** `public/models/aasist.onnx`
- **Model ID:** `aasist-asvspoof2019-la`
- **Upstream:** `https://huggingface.co/SpeechAntiSpoofingBenchmarks/AASIST` / `https://github.com/clovaai/aasist` (`arXiv:2110.01200`, ICASSP 2022)
- **License:** MIT (`public/models/LICENSE-AASIST.txt`)
- **Size / SHA-256:** `1,615,195` bytes / `130e536266b7c537f9a13029e1612a9f392fd1cc827783683b6d1c062a3db5e1`
- **Architecture:** AASIST SincConv + RawNet2 residual encoder + heterogeneous stacking GAT.
- **Input tensor:** `wav`, shape `[1, 64600]`, dtype `float32`, sample rate `16,000 Hz` (~`4.0375 s`).
- **Preprocessing version:** `aasist-16khz-padfixed-64600-v1`
  - Mono downsampled to `16,000 Hz`.
  - Non-finite values replaced with `0.0`.
  - Fixed length `64,600` samples: truncate if longer, tile-repeat (`data_utils.pad()`) if shorter.
- **Output tensor:** `logits`, shape `[1, 2]`, dtype `float32` — `[spoof_logit, bonafide_logit]` uncalibrated.

## 3. Face Landmarker Asset (Geometry Only)

- **Asset:** `public/models/face_landmarker.task`
- **Model Version:** `google-mediapipe-face-landmarker-float16-1`
- **Package:** `@mediapipe/tasks-vision@1.3.0` (Apache-2.0)
- **Size / SHA-256:** `3,758,596` bytes / `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`
- **Usage:** Browser-local facial landmark geometry only (no identity recognition, embeddings, or authenticity classification).

## 4. Browser Runtime Settings & Decision Thresholds

Source: `src/lib/forensic/workers/screening.worker.ts`, `src/lib/forensic/model-screening.ts`.

- **Execution provider:** `onnxruntime-web/wasm` (`executionProviders: ["wasm"]`)
- **WASM flags:** `numThreads = 1`, `simd = true`, `proxy = false`, bundled Emscripten glue (`wasmPaths.wasm` only for strict CSP compatibility).
- **Timeouts:** inference timeout `45,000 ms`, worker close timeout `1,500 ms`.
- **Category thresholds (experimental, uncalibrated):**
  - `score <= 0.35`: `NO_SUPPORTED_INDICATORS`
  - `0.35 < score < 0.65`: `INCONCLUSIVE_INSUFFICIENT_EVIDENCE`
  - `score >= 0.65`: `POTENTIAL_MANIPULATION_INDICATORS`
  - Overall Phase 1 case report disposition remains **`INCONCLUSIVE`**.
