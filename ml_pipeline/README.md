# MeetShield Isolated ML Pipeline (`ml_pipeline/`)

Standalone, isolated Python ML engineering foundation for future face-swap model fine-tuning and audio anti-spoofing evaluation.

## Isolation Guarantees

- **Zero coupling to the web application:** Nothing in `src/`, `server/`, or `package.json` imports or depends on `ml_pipeline/`.
- **Read-only model boundary:** Training and export scripts refuse to write into `public/models/`. Versioned artifacts are written strictly to `ml_pipeline/artifacts/<model_name>/<version>/`.
- **No deferred dataset downloads:** Neither FaceForensics++ nor ASVspoof is downloaded, scraped, mirrored, or accessed by scripts in this directory. Validators and evaluators operate strictly on local, user-supplied paths after you obtain authorized dataset access.
- **Scientific honesty:** All outputs must distinguish mock/pipeline smoke tests from real ground-truth scientific evaluations. When ASV scores or cost parameters are missing, `min t-DCF` is explicitly reported as `NOT_COMPUTED`.

## Directory Structure

```text
ml_pipeline/
├── README.md
├── requirements-ml.txt
├── configs/
│   ├── face_swap_default.json
│   └── audio_eval_default.json
├── datasets/
│   ├── ffpp/validator.py
│   ├── asvspoof/validator.py
│   └── manifests/schema.json
├── preprocessing/
│   └── face_roi.py
├── training/
│   └── face_swap/train.py
├── scripts/
│   └── export_and_parity.py
├── eval/
│   └── audio/evaluate_aasist.py
├── reports/
│   ├── runtime_contract_baseline.md
│   └── fp32_checkpoint_investigation.md
├── tests/
│   └── test_ml_pipeline.py
└── artifacts/                  # gitignored versioned outputs
```

## Quick Start (Stdlib Smoke Tests — Zero External Downloads)

```powershell
python -m unittest discover -s ml_pipeline/tests -v
```

## Optional Full ML Environment (Future Training / ONNX Export)

```powershell
python -m venv ml_pipeline/.venv
ml_pipeline\.venv\Scripts\python -m pip install -r ml_pipeline/requirements-ml.txt
```

## CLI Usage Examples (Future Local Datasets)

Validate a local FaceForensics++ directory (dry run):

```powershell
python ml_pipeline/datasets/ffpp/validator.py --dataset-dir D:\datasets\ffpp --compression c23 --dry-run
```

Validate a local ASVspoof directory + protocol file (dry run):

```powershell
python ml_pipeline/datasets/asvspoof/validator.py --dataset-dir D:\datasets\asvspoof2019\LA --protocol-file D:\datasets\asvspoof2019\LA\protocols\eval.txt --dry-run
```

Run read-only AASIST evaluation on a local dataset:

```powershell
python ml_pipeline/eval/audio/evaluate_aasist.py --dataset-dir D:\datasets\asvspoof2019\LA --protocol-file D:\datasets\asvspoof2019\LA\protocols\eval.txt --model-path public/models/aasist.onnx --output ml_pipeline/artifacts/aasist_eval/run_001/report.json
```

Run training scaffold smoke check on local JSONL manifest:

```powershell
python ml_pipeline/training/face_swap/train.py --config ml_pipeline/configs/face_swap_default.json --dry-run
```
