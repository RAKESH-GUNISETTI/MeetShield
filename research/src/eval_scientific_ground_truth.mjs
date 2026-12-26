import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import * as ort from "onnxruntime-web/wasm";

const RESEARCH_ROOT = path.join(process.env["LOCALAPPDATA"] || os.tmpdir(), "meetshield-research");
const UNIDATAPRO_DIR = path.join(RESEARCH_ROOT, "unidatapro-cc-by-nc-nd-4.0");
const MODEL_PATH = path.resolve("public/models/community-forensics-vit-int8.onnx");
const RESULT_PATH = path.resolve("research/results/scientific-eval-2026-12-23.json");
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

fs.mkdirSync(UNIDATAPRO_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function preprocessBufferToViT384(imgBuffer, tmpPrefix) {
  const tmpFile = path.join(
    os.tmpdir(),
    `${tmpPrefix}-${process.pid}-${Math.random().toString(36).slice(2)}.bin`,
  );
  fs.writeFileSync(tmpFile, imgBuffer);
  try {
    const raw = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-i",
      tmpFile,
      "-vf",
      "scale=440:440:force_original_aspect_ratio=increase:flags=bicubic,crop=384:384",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ]);
    return rgb24ToNchw(raw);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function extractVideoFrameToViT384(videoPath, timestampSec) {
  const raw = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-ss",
    String(Math.max(0, timestampSec).toFixed(3)),
    "-i",
    videoPath,
    "-frames:v",
    "1",
    "-vf",
    "scale=440:440:force_original_aspect_ratio=increase:flags=bicubic,crop=384:384",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  if (raw.length < 384 * 384 * 3) {
    throw new Error(`Incomplete frame at ${timestampSec}s for ${videoPath}`);
  }
  return rgb24ToNchw(raw);
}

function rgb24ToNchw(raw) {
  const hw = 384 * 384;
  const out = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    out[i] = ((raw[i * 3] ?? 0) / 255.0 - MEAN[0]) / STD[0];
    out[hw + i] = ((raw[i * 3 + 1] ?? 0) / 255.0 - MEAN[1]) / STD[1];
    out[2 * hw + i] = ((raw[i * 3 + 2] ?? 0) / 255.0 - MEAN[2]) / STD[2];
  }
  return out;
}

function probeVideo(filePath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,width,height,r_frame_rate:format=duration",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  const stream = parsed.streams?.[0] ?? {};
  return {
    codec: stream.codec_name ?? "unknown",
    width: Number(stream.width ?? 0),
    height: Number(stream.height ?? 0),
    frameRate: stream.r_frame_rate ?? null,
    durationSec: Number(parsed.format?.duration ?? 0),
  };
}

function computeMetrics(records, threshold = 0.5) {
  let tp = 0,
    tn = 0,
    fp = 0,
    fn = 0,
    inconclusive = 0;
  for (const r of records) {
    if (r.score > 0.35 && r.score < 0.65) inconclusive += 1;
    const pred = r.score >= threshold ? 1 : 0;
    if (r.label === 1 && pred === 1) tp += 1;
    else if (r.label === 0 && pred === 0) tn += 1;
    else if (r.label === 0 && pred === 1) fp += 1;
    else fn += 1;
  }
  const n = records.length;
  const accuracy = n > 0 ? (tp + tn) / n : 0;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const fnr = fn + tp > 0 ? fn / (fn + tp) : 0;

  const sorted = [...records].sort((a, b) => b.score - a.score);
  const totalPos = records.filter((r) => r.label === 1).length;
  const totalNeg = n - totalPos;
  let rocAuc = null,
    prAuc = null;
  if (totalPos > 0 && totalNeg > 0) {
    let prevFpr = 0,
      prevTpr = 0,
      area = 0,
      curTp = 0,
      curFp = 0,
      prArea = 0,
      prevRecall = 0;
    for (const item of sorted) {
      if (item.label === 1) curTp += 1;
      else curFp += 1;
      const curTpr = curTp / totalPos;
      const curFpr = curFp / totalNeg;
      const curPrec = curTp / (curTp + curFp);
      area += ((curFpr - prevFpr) * (curTpr + prevTpr)) / 2;
      if (curTpr > prevRecall) {
        prArea += (curTpr - prevRecall) * curPrec;
        prevRecall = curTpr;
      }
      prevFpr = curFpr;
      prevTpr = curTpr;
    }
    rocAuc = Number(area.toFixed(4));
    prAuc = Number(prArea.toFixed(4));
  }

  return {
    threshold: Number(threshold.toFixed(4)),
    sampleCount: n,
    accuracy: Number(accuracy.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    falsePositiveRate: Number(fpr.toFixed(4)),
    falseNegativeRate: Number(fnr.toFixed(4)),
    inconclusiveBandRate: n > 0 ? Number((inconclusive / n).toFixed(4)) : 0,
    confusionMatrix: { tp, tn, fp, fn },
    rocAuc,
    prAuc,
  };
}

function calibrateYoudenThreshold(calibRecords) {
  let bestT = 0.5;
  let bestJ = -Infinity;
  const candidates = [];
  for (let t = 0.05; t <= 0.95; t += 0.01) candidates.push(Number(t.toFixed(2)));
  for (const t of candidates) {
    const m = computeMetrics(calibRecords, t);
    const j = m.recall - m.falsePositiveRate;
    if (j > bestJ || (j === bestJ && Math.abs(t - 0.5) < Math.abs(bestT - 0.5))) {
      bestJ = j;
      bestT = t;
    }
  }
  return { threshold: bestT, youdenJ: Number(bestJ.toFixed(4)) };
}

function summarizeLatency(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return {
    n: values.length,
    meanMs: Number((sum / values.length).toFixed(1)),
    medianMs: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(1)),
    p95Ms: Number((sorted[p95Idx] ?? 0).toFixed(1)),
  };
}

async function fetchCommForSplitSamples(targetPerClass = 40) {
  const realOffsets = [
    0, 200, 700, 1400, 2400, 3400, 4400, 5400, 6400, 7400, 8400, 9400, 10400, 11400, 12400,
  ];
  const fakeOffsets = [
    15500, 17500, 19500, 21500, 23500, 25500, 27500, 29500, 31500, 33500, 35500, 37500, 39500,
    41500, 43500,
  ];
  const reals = [],
    fakes = [],
    seen = new Set();

  async function pull(offset, wantLabel, bucket) {
    if (bucket.length >= targetPerClass) return;
    const url = `https://datasets-server.huggingface.co/rows?dataset=OwensLab/CommunityForensics-Eval&config=default&split=CompEval&offset=${offset}&length=6`;
    const res = await fetch(url);
    if (!res.ok) return;
    const json = await res.json();
    for (const item of json.rows ?? []) {
      const row = item.row;
      if (!row || row.label !== wantLabel || typeof row.image_data !== "string") continue;
      const source =
        wantLabel === 0
          ? String(row.real_source ?? "unknown")
          : String(row.model_name ?? "unknown");
      const key = `${source}|${row.image_name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bucket.push({
        id: key,
        label: wantLabel,
        source,
        imageName: String(row.image_name),
        buffer: Buffer.from(row.image_data, "base64"),
      });
      if (bucket.length >= targetPerClass) break;
    }
  }

  for (const off of realOffsets) await pull(off, 0, reals);
  for (const off of fakeOffsets) await pull(off, 1, fakes);

  // Deterministic interleaved split so calibration & held-out test have identical class balance
  const calibration = [];
  const test = [];
  reals.forEach((s, idx) => (idx % 2 === 0 ? calibration : test).push(s));
  fakes.forEach((s, idx) => (idx % 2 === 0 ? calibration : test).push(s));
  return { calibration, test };
}

async function downloadUniDataProPairs() {
  const csvRes = await fetch(
    "https://huggingface.co/datasets/UniDataPro/deepfake-videos-dataset/raw/main/DeepFake%20Videos%20Dataset.csv",
  );
  if (!csvRes.ok) throw new Error(`Failed to fetch UniDataPro CSV: ${csvRes.status}`);
  const csvText = await csvRes.text();
  const lines = csvText.trim().split(/\r?\n/).slice(1);
  const manifest = [];
  for (const line of lines) {
    const [id, fakeRel, , realRel] = line.split(",").map((s) => s.trim());
    if (!id || !fakeRel || !realRel) continue;
    for (const [rel, label, mtype] of [
      [realRel, 0, "GENUINE_ORIGINAL"],
      [fakeRel, 1, "AI_FACE_OVERLAY_DEEPFAKE"],
    ]) {
      const localPath = path.join(UNIDATAPRO_DIR, rel.replace(/\//g, path.sep));
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      if (!fs.existsSync(localPath)) {
        const url = `https://huggingface.co/datasets/UniDataPro/deepfake-videos-dataset/resolve/main/${rel}`;
        const r = await fetch(url);
        if (!r.ok) {
          manifest.push({
            video_id: `${id}-${label}`,
            source_video_id: id,
            rel,
            label,
            manipulation_type: mtype,
            status: `HTTP_${r.status}`,
          });
          continue;
        }
        const buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync(localPath, buf);
      }
      const bytes = fs.readFileSync(localPath);
      const specs = probeVideo(localPath);
      manifest.push({
        video_id: `unidatapro-${id}-${label === 0 ? "real" : "fake"}`,
        dataset: "UniDataPro/deepfake-videos-dataset",
        source_video_id: `unidatapro-pair-${id}`,
        relPath: rel,
        localPath,
        label,
        manipulation_type: mtype,
        split: "cross_dataset_test",
        size_bytes: bytes.byteLength,
        sha256: sha256(bytes),
        video_duration: Number(specs.durationSec.toFixed(3)),
        resolution: `${specs.width}x${specs.height}`,
        frame_rate: specs.frameRate,
        codec: specs.codec,
        license_status: "cc-by-nc-nd-4.0 (research evaluation only, non-commercial)",
        provenance: `https://huggingface.co/datasets/UniDataPro/deepfake-videos-dataset/resolve/main/${rel}`,
      });
    }
  }
  return manifest;
}

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths =
  pathToFileURL(path.resolve("node_modules/onnxruntime-web/dist")).href + "/";
const modelBytes = fs.readFileSync(MODEL_PATH);
const modelSha256 = sha256(modelBytes);
const init0 = performance.now();
const session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
  executionProviders: ["wasm"],
});
const initLatencyMs = Number((performance.now() - init0).toFixed(1));

async function runTensor(tensorData) {
  const t0 = performance.now();
  const out = await session.run({
    [session.inputNames[0]]: new ort.Tensor("float32", tensorData, [1, 3, 384, 384]),
  });
  const latencyMs = performance.now() - t0;
  const logit = Number(out[session.outputNames[0]].data[0]);
  const score = 1 / (1 + Math.exp(-logit));
  return {
    logit: Number(logit.toFixed(4)),
    score: Number(score.toFixed(4)),
    latencyMs: Number(latencyMs.toFixed(1)),
  };
}

console.log(
  "[1/2] Fetching & evaluating CommunityForensics-Eval CompEval (calibration + held-out test)...",
);
const { calibration, test } = await fetchCommForSplitSamples(30); // 60 total: 30 calib / 30 held-out test
const calibRecords = [];
const testRecords = [];
const latencies = [];

for (const s of calibration) {
  const res = await runTensor(preprocessBufferToViT384(s.buffer, "cf-cal"));
  latencies.push(res.latencyMs);
  calibRecords.push({ id: s.id, source: s.source, label: s.label, split: "calibration", ...res });
}
for (const s of test) {
  const res = await runTensor(preprocessBufferToViT384(s.buffer, "cf-test"));
  latencies.push(res.latencyMs);
  testRecords.push({ id: s.id, source: s.source, label: s.label, split: "held_out_test", ...res });
}

const overlapIds = calibRecords.filter((c) => testRecords.some((t) => t.id === c.id)).length;
const calibrated = calibrateYoudenThreshold(calibRecords);
const calibMetricsDefault = computeMetrics(calibRecords, 0.5);
const testMetricsDefault = computeMetrics(testRecords, 0.5);
const testMetricsCalibrated = computeMetrics(testRecords, calibrated.threshold);

console.log(
  "[2/2] Downloading & evaluating UniDataPro paired videos (3-frame 25%/50%/75% cross-dataset test)...",
);
const videoManifest = await downloadUniDataProPairs();
const videoRecords = [];
const videoLatencies = [];

for (const entry of videoManifest) {
  if (
    !entry.localPath ||
    !fs.existsSync(entry.localPath) ||
    !entry.video_duration ||
    entry.video_duration <= 0
  ) {
    videoRecords.push({ ...entry, status: entry.status ?? "INVALID_OR_UNREADABLE", score: null });
    continue;
  }
  const timestamps = [0.25, 0.5, 0.75].map((p) =>
    Math.min(Math.max(0.05, entry.video_duration - 0.1), entry.video_duration * p),
  );
  const frameScores = [];
  for (const ts of timestamps) {
    try {
      const tensor = extractVideoFrameToViT384(entry.localPath, ts);
      const r = await runTensor(tensor);
      videoLatencies.push(r.latencyMs);
      frameScores.push({ timestampSec: Number(ts.toFixed(2)), ...r });
    } catch (err) {
      frameScores.push({ timestampSec: Number(ts.toFixed(2)), error: String(err) });
    }
  }
  const valid = frameScores.filter((f) => typeof f.score === "number");
  const meanScore = valid.length ? valid.reduce((a, b) => a + b.score, 0) / valid.length : null;
  const meanLogit = valid.length ? valid.reduce((a, b) => a + b.logit, 0) / valid.length : null;
  const { localPath: _omit, ...publicEntry } = entry;
  videoRecords.push({
    ...publicEntry,
    status: valid.length ? "EVALUATED" : "INVALID_FRAMES",
    frameCount: valid.length,
    frameScores,
    logit: meanLogit !== null ? Number(meanLogit.toFixed(4)) : null,
    score: meanScore !== null ? Number(meanScore.toFixed(4)) : null,
  });
}

await session.release();

const evaluatedVideos = videoRecords.filter((r) => typeof r.score === "number");
const shortClipVideos = evaluatedVideos.filter(
  (r) => r.video_duration >= 5 && r.video_duration <= 15,
);
const crossDatasetDefault = computeMetrics(evaluatedVideos, 0.5);
const crossDatasetCalibrated = computeMetrics(evaluatedVideos, calibrated.threshold);
const shortClipMetrics = shortClipVideos.length
  ? computeMetrics(shortClipVideos, calibrated.threshold)
  : null;

const output = {
  evaluatedAt: new Date().toISOString(),
  model: {
    id: "community-forensics-vit-int8",
    source: "https://huggingface.co/buildborderless/CommunityForensics-DeepfakeDet-ViT",
    license: "MIT",
    sha256: modelSha256,
    preprocessing: "ffmpeg scale shortest-440 bicubic + center crop 384x384 + CLIP mean/std NCHW",
    videoAggregation: "3-frame uniform mean (25%/50%/75% duration)",
    runtime: "onnxruntime-web/wasm (numThreads=1, CPU WASM)",
    initLatencyMs,
  },
  commForCompEval: {
    dataset: "OwensLab/CommunityForensics-Eval (CompEval)",
    license: "cc-by-nc-sa-4.0",
    leakageCheck: {
      calibrationCount: calibRecords.length,
      testCount: testRecords.length,
      overlappingIds: overlapIds,
    },
    calibrationSelection: calibrated,
    calibrationMetricsAt050: calibMetricsDefault,
    heldOutTestMetricsAt050: testMetricsDefault,
    heldOutTestMetricsAtCalibratedThreshold: testMetricsCalibrated,
    latency: summarizeLatency(latencies),
    calibrationSamples: calibRecords,
    heldOutTestSamples: testRecords,
  },
  crossDatasetVideoEval: {
    dataset: "UniDataPro/deepfake-videos-dataset",
    license: "cc-by-nc-nd-4.0",
    localStorageRootOutsideRepo: UNIDATAPRO_DIR,
    totalDownloadedBytes: videoManifest.reduce((a, b) => a + (b.size_bytes ?? 0), 0),
    evaluatedVideoCount: evaluatedVideos.length,
    shortClip5to15sCount: shortClipVideos.length,
    metricsAt050: crossDatasetDefault,
    metricsAtCalibratedThreshold: crossDatasetCalibrated,
    shortClip5to15sMetricsAtCalibrated: shortClipMetrics,
    latencyPerFrame: summarizeLatency(videoLatencies),
    videos: videoRecords,
  },
  gatedDatasetsNotDownloaded: [
    {
      name: "FaceForensics++",
      url: "https://github.com/ondyari/FaceForensics",
      reason: "Requires Google Form submission & maintainer approval.",
    },
    {
      name: "Celeb-DF v2",
      url: "https://github.com/yuezunli/celeb-deepfakeforensics",
      reason: "Requires Google/Tencent request form & terms acceptance.",
    },
    {
      name: "DFDC",
      url: "https://www.kaggle.com/c/deepfake-detection-challenge/data",
      reason: "Requires Kaggle login & competition rules acceptance.",
    },
    {
      name: "Deepfake-Eval-2024",
      url: "https://huggingface.co/datasets/nuriachandra/Deepfake-Eval-2024",
      reason: "HuggingFace gated=manual; requires user account approval.",
    },
  ],
};

fs.writeFileSync(RESULT_PATH, JSON.stringify(output, null, 2) + "\n");
// Also save manifest copy alongside the external research directory (outside repo)
fs.writeFileSync(
  path.join(RESEARCH_ROOT, "ground-truth-manifest-2026-12-23.json"),
  JSON.stringify(
    {
      generatedAt: output.evaluatedAt,
      uniDataProVideos: videoRecords.map(({ frameScores: _fs, ...rest }) => rest),
    },
    null,
    2,
  ) + "\n",
);

console.log(
  JSON.stringify(
    {
      commForLeakageOverlap: overlapIds,
      calibrationSelection: calibrated,
      commForTestAt050: testMetricsDefault,
      commForTestAtCalibrated: testMetricsCalibrated,
      uniDataProCount: evaluatedVideos.length,
      uniDataProBytes: output.crossDatasetVideoEval.totalDownloadedBytes,
      uniDataProAt050: crossDatasetDefault,
      uniDataProAtCalibrated: crossDatasetCalibrated,
      shortClip5to15sCount: shortClipVideos.length,
      shortClipMetrics,
      perVideo: videoRecords.map((v) => ({
        id: v.video_id,
        label: v.label,
        dur: v.video_duration,
        res: v.resolution,
        codec: v.codec,
        score: v.score,
      })),
    },
    null,
    2,
  ),
);
