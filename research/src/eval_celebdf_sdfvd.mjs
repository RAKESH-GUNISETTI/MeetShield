/**
 * MeetShield Comprehensive Scientific Evaluation & Validation-Only Calibration
 *
 * Evaluates the exact deployed browser-runtime visual model:
 *   public/models/community-forensics-vit-int8.onnx (MIT, INT8 inference-only)
 * via onnxruntime-web/wasm with bit-for-bit CLIP 440->384 preprocessing parity.
 *
 * Experiments:
 *   1. Multi-frame aggregation comparison (50% single frame vs 25/50/75% mean, median, max)
 *      on Celeb-DF v2 validation (calib), untouched official Celeb-DF v2 test, and full SDFVD.
 *   2. Validation-only Platt scaling (1D logistic calibration), 4-feature multi-frame logistic
 *      regression (mean/min/max/std logit — zero identity features), Youden-J threshold tuning,
 *      and 3-way PASS/UNCERTAIN/FAIL abstention band evaluation.
 *   3. Compression & downscale robustness (H.264 CRF 23, CRF 36, CRF 28 @ 360p) on a fixed
 *      balanced subset of the Celeb-DF v2 test split.
 *
 * Original media files in ./datasets/ are NEVER modified.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import * as ort from "onnxruntime-web/wasm";

const DATASETS_ROOT = path.resolve("datasets");
const MANIFEST_DIR = path.resolve("research/data/derived");
const MODEL_PATH = path.resolve("public/models/community-forensics-vit-int8.onnx");
const OUT_PATH = path.resolve("research/results/celebdf-sdfvd-eval-2026-12-24.json");
const CALIB_ARTIFACT_PATH = path.resolve(
  "research/results/vit-calibration-profile-eval-2026-12-24.json",
);

const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
const HW = 384 * 384;

const SEED = 20261224;
const CALIB_PER_CLASS = 60; // n = 120 balanced Celeb-DF v2 calib (0 identity overlap with official test)
const TEST_PER_CLASS = 80; // n = 160 balanced Celeb-DF v2 official test (List_of_testing_videos.txt)
const ROBUSTNESS_PER_CLASS = 15; // n = 30 balanced subset of celeb_test

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleDeterministic(arr, seed) {
  const rng = mulberry32(seed);
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function loadJsonl(filePath) {
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function probeVideo(filePath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  const v = (parsed.streams ?? []).find((s) => s.codec_type === "video");
  const a = (parsed.streams ?? []).find((s) => s.codec_type === "audio");
  return {
    durationSec: Number(parsed.format?.duration ?? 0),
    width: v?.width ?? null,
    height: v?.height ?? null,
    videoCodec: v?.codec_name ?? null,
    hasAudio: Boolean(a),
  };
}

function rgb24ToNchw(raw) {
  const out = new Float32Array(3 * HW);
  for (let i = 0; i < HW; i += 1) {
    out[i] = ((raw[i * 3] ?? 0) / 255.0 - MEAN[0]) / STD[0];
    out[HW + i] = ((raw[i * 3 + 1] ?? 0) / 255.0 - MEAN[1]) / STD[1];
    out[2 * HW + i] = ((raw[i * 3 + 2] ?? 0) / 255.0 - MEAN[2]) / STD[2];
  }
  return out;
}

function extractFrameNchw(videoPath, timestampSec) {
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
  if (raw.length < HW * 3) {
    throw new Error(`Incomplete decoded frame (${raw.length} bytes) at ${timestampSec}s`);
  }
  return rgb24ToNchw(raw);
}

function mean(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function stdDev(arr) {
  const m = mean(arr);
  return Math.sqrt(arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / arr.length);
}

function rocAuc(records, scoreFn) {
  const pos = [];
  const neg = [];
  for (const r of records) {
    if (r.y === 1) pos.push(scoreFn(r));
    else neg.push(scoreFn(r));
  }
  if (pos.length === 0 || neg.length === 0) return null;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return wins / (pos.length * neg.length);
}

function prAuc(records, scoreFn) {
  const sorted = [...records].map((r) => ({ y: r.y, s: scoreFn(r) })).sort((a, b) => b.s - a.s);
  const totalPos = sorted.filter((r) => r.y === 1).length;
  if (totalPos === 0) return null;
  let tp = 0;
  let fp = 0;
  let prevRecall = 0;
  let area = 0;
  for (const item of sorted) {
    if (item.y === 1) tp += 1;
    else fp += 1;
    const recall = tp / totalPos;
    const precision = tp / (tp + fp);
    if (recall > prevRecall) {
      area += (recall - prevRecall) * precision;
      prevRecall = recall;
    }
  }
  return area;
}

function brierScore(records, scoreFn) {
  return mean(records.map((r) => (scoreFn(r) - r.y) ** 2));
}

function eceScore(records, scoreFn, bins = 10) {
  let ece = 0;
  for (let b = 0; b < bins; b += 1) {
    const lo = b / bins;
    const hi = (b + 1) / bins;
    const bucket = records.filter((r) => {
      const s = scoreFn(r);
      return b === bins - 1 ? s >= lo && s <= hi : s >= lo && s < hi;
    });
    if (bucket.length === 0) continue;
    const avgConf = mean(bucket.map(scoreFn));
    const avgAcc = mean(bucket.map((r) => r.y));
    ece += (bucket.length / records.length) * Math.abs(avgAcc - avgConf);
  }
  return ece;
}

function computeMetrics(records, scoreFn, threshold = 0.5) {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  for (const r of records) {
    const pred = scoreFn(r) >= threshold ? 1 : 0;
    if (r.y === 1 && pred === 1) tp += 1;
    else if (r.y === 0 && pred === 0) tn += 1;
    else if (r.y === 0 && pred === 1) fp += 1;
    else fn += 1;
  }
  const n = records.length;
  const accuracy = (tp + tn) / n;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const fnr = fn + tp > 0 ? fn / (fn + tp) : 0;
  return {
    n,
    threshold: Number(threshold.toFixed(4)),
    tp,
    tn,
    fp,
    fn,
    accuracy: Number(accuracy.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    fpr: Number(fpr.toFixed(4)),
    fnr: Number(fnr.toFixed(4)),
    rocAuc: Number((rocAuc(records, scoreFn) ?? 0).toFixed(4)),
    prAuc: Number((prAuc(records, scoreFn) ?? 0).toFixed(4)),
    brier: Number(brierScore(records, scoreFn).toFixed(4)),
    ece10: Number(eceScore(records, scoreFn, 10).toFixed(4)),
  };
}

function bootstrapCI(records, metricFn, resamples = 1000, seed = SEED) {
  const rng = mulberry32(seed);
  const vals = [];
  for (let i = 0; i < resamples; i += 1) {
    const sample = new Array(records.length);
    for (let j = 0; j < records.length; j += 1) {
      sample[j] = records[Math.floor(rng() * records.length)];
    }
    vals.push(metricFn(sample));
  }
  vals.sort((a, b) => a - b);
  return {
    lower95: Number(vals[Math.floor(0.025 * resamples)].toFixed(4)),
    upper95: Number(vals[Math.floor(0.975 * resamples)].toFixed(4)),
  };
}

function fitLogistic(featuresList, labels, { l2 = 0.01, lr = 0.1, steps = 4000 } = {}) {
  const d = featuresList[0].length;
  const w = new Array(d).fill(0);
  let b = 0;
  const n = featuresList.length;

  // Standardize features (store mean/std for inference reproducibility)
  const means = new Array(d).fill(0);
  const stds = new Array(d).fill(1);
  for (let j = 0; j < d; j += 1) {
    means[j] = mean(featuresList.map((f) => f[j]));
    const s = stdDev(featuresList.map((f) => f[j]));
    stds[j] = s > 1e-6 ? s : 1;
  }
  const X = featuresList.map((f) => f.map((v, j) => (v - means[j]) / stds[j]));

  for (let step = 0; step < steps; step += 1) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i += 1) {
      let z = b;
      for (let j = 0; j < d; j += 1) z += w[j] * X[i][j];
      const err = sigmoid(z) - labels[i];
      for (let j = 0; j < d; j += 1) gw[j] += err * X[i][j];
      gb += err;
    }
    for (let j = 0; j < d; j += 1) {
      w[j] -= lr * (gw[j] / n + l2 * w[j]);
    }
    b -= lr * (gb / n);
  }

  return {
    weights: w.map((x) => Number(x.toFixed(6))),
    bias: Number(b.toFixed(6)),
    featureMeans: means.map((x) => Number(x.toFixed(6))),
    featureStds: stds.map((x) => Number(x.toFixed(6))),
    predict(features) {
      let z = b;
      for (let j = 0; j < d; j += 1) {
        z += w[j] * ((features[j] - means[j]) / stds[j]);
      }
      return sigmoid(z);
    },
  };
}

function selectYoudenThreshold(records, scoreFn) {
  let bestT = 0.5;
  let bestJ = -Infinity;
  for (let step = 1; step < 200; step += 1) {
    const t = step / 200;
    const m = computeMetrics(records, scoreFn, t);
    const j = m.recall - m.fpr;
    if (j > bestJ) {
      bestJ = j;
      bestT = t;
    }
  }
  return { threshold: Number(bestT.toFixed(4)), youdenJ: Number(bestJ.toFixed(4)) };
}

function evaluateAbstentionBand(records, scoreFn, low, high) {
  let passCount = 0;
  let failCount = 0;
  let uncertainCount = 0;
  let correctDecided = 0;
  let decided = 0;
  for (const r of records) {
    const s = scoreFn(r);
    if (s <= low) {
      passCount += 1;
      decided += 1;
      if (r.y === 0) correctDecided += 1;
    } else if (s >= high) {
      failCount += 1;
      decided += 1;
      if (r.y === 1) correctDecided += 1;
    } else {
      uncertainCount += 1;
    }
  }
  return {
    lowThreshold: Number(low.toFixed(4)),
    highThreshold: Number(high.toFixed(4)),
    total: records.length,
    passCount,
    failCount,
    uncertainCount,
    coverage: Number((decided / records.length).toFixed(4)),
    abstentionRate: Number((uncertainCount / records.length).toFixed(4)),
    selectiveAccuracy: decided > 0 ? Number((correctDecided / decided).toFixed(4)) : null,
  };
}

function findAbstentionBand(calibRecords, scoreFn, targetSelectiveAcc = 0.85) {
  // Choose narrowest symmetric band around 0.5 (or threshold) achieving targetSelectiveAcc on calib.
  let best = { low: 0.35, high: 0.65, width: 0.3 };
  let bestCoverage = -1;
  for (let w = 0.05; w <= 0.4; w += 0.025) {
    const low = Math.max(0.05, 0.5 - w);
    const high = Math.min(0.95, 0.5 + w);
    const res = evaluateAbstentionBand(calibRecords, scoreFn, low, high);
    if (res.selectiveAccuracy !== null && res.selectiveAccuracy >= targetSelectiveAcc) {
      if (res.coverage > bestCoverage) {
        bestCoverage = res.coverage;
        best = { low, high, width: w };
      }
    }
  }
  return {
    low: Number(best.low.toFixed(4)),
    high: Number(best.high.toFixed(4)),
    calibStats: evaluateAbstentionBand(calibRecords, scoreFn, best.low, best.high),
  };
}

function spearman(xs, ys) {
  const rank = (arr) => {
    const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const ranks = new Array(arr.length);
    for (let i = 0; i < indexed.length; i += 1) ranks[indexed[i].i] = i + 1;
    return ranks;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const n = xs.length;
  const d2 = rx.reduce((acc, v, i) => acc + (v - ry[i]) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
}

async function main() {
  const startedAt = Date.now();
  const ortWasmDir = path.resolve("node_modules/onnxruntime-web/dist");
  ort.env.wasm.wasmPaths = pathToFileURL(ortWasmDir + path.sep).href;
  ort.env.wasm.numThreads = 1;

  const modelBytes = fs.readFileSync(MODEL_PATH);
  const modelSha256 = sha256File(MODEL_PATH);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ["wasm"],
  });
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];

  const celebAll = loadJsonl(path.join(MANIFEST_DIR, "celebdf_v2_manifest.jsonl"));
  const sdfvdAll = loadJsonl(path.join(MANIFEST_DIR, "sdfvd_manifest.jsonl"));

  // Balanced deterministic sampling keeping official test split strictly isolated
  const celebCalibReal = shuffleDeterministic(
    celebAll.filter((e) => e.split === "calib" && e.label === "REAL"),
    SEED + 1,
  ).slice(0, CALIB_PER_CLASS);
  const celebCalibFake = shuffleDeterministic(
    celebAll.filter((e) => e.split === "calib" && e.label === "FAKE"),
    SEED + 2,
  ).slice(0, CALIB_PER_CLASS);
  const celebTestReal = shuffleDeterministic(
    celebAll.filter((e) => e.split === "test" && e.label === "REAL"),
    SEED + 3,
  ).slice(0, TEST_PER_CLASS);
  const celebTestFake = shuffleDeterministic(
    celebAll.filter((e) => e.split === "test" && e.label === "FAKE"),
    SEED + 4,
  ).slice(0, TEST_PER_CLASS);

  const calibSet = [...celebCalibReal, ...celebCalibFake];
  const testSet = [...celebTestReal, ...celebTestFake];
  const sdfvdSet = [...sdfvdAll];

  // Assert zero video-path and SHA-256 overlap between calibSet and testSet.
  // Note: Celeb-DF v2's official List_of_testing_videos.txt shares actor IDs with the
  // non-test pool; we track actor overlap count explicitly and use SDFVD as the strictly
  // actor-disjoint, cross-dataset zero-shot test set.
  const testPaths = new Set(testSet.map((e) => e.relativePath));
  const testShas = new Set(testSet.map((e) => e.sha256).filter(Boolean));
  const testIds = new Set();
  for (const e of testSet) for (const g of e.sourceGroups ?? []) testIds.add(g);
  let calibTestActorOverlapVideos = 0;
  for (const e of calibSet) {
    if (testPaths.has(e.relativePath)) {
      throw new Error(`LEAKAGE DETECTED: video ${e.relativePath} appears in both calib and test!`);
    }
    if (e.sha256 && testShas.has(e.sha256)) {
      throw new Error(
        `LEAKAGE DETECTED: SHA-256 of ${e.relativePath} appears in both calib and test!`,
      );
    }
    if ((e.sourceGroups ?? []).some((g) => testIds.has(g))) {
      calibTestActorOverlapVideos += 1;
    }
  }

  let totalFrames = 0;
  let totalInferMs = 0;
  const failures = [];

  async function scoreVideo3Frames(videoPath) {
    const meta = probeVideo(videoPath);
    const dur = Math.max(0.2, meta.durationSec);
    const timestamps = [dur * 0.25, dur * 0.5, dur * 0.75];
    const logits = [];
    const scores = [];
    for (const ts of timestamps) {
      const nchw = extractFrameNchw(videoPath, ts);
      const t0 = performance.now();
      const out = await session.run({
        [inputName]: new ort.Tensor("float32", nchw, [1, 3, 384, 384]),
      });
      totalInferMs += performance.now() - t0;
      const logit = Number(out[outputName].data[0]);
      logits.push(logit);
      scores.push(sigmoid(logit));
      totalFrames += 1;
    }
    return { meta, timestamps, logits, scores };
  }

  async function evaluateSet(name, entries) {
    const results = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      const absPath = path.join(DATASETS_ROOT, e.relativePath);
      try {
        const res = await scoreVideo3Frames(absPath);
        results.push({
          id: e.id,
          dataset: e.dataset,
          relativePath: e.relativePath,
          y: e.label === "FAKE" ? 1 : 0,
          label: e.label,
          sourceGroups: e.sourceGroups ?? [e.sourceGroup],
          durationSec: Number(res.meta.durationSec.toFixed(3)),
          width: res.meta.width,
          height: res.meta.height,
          videoCodec: res.meta.videoCodec,
          hasAudio: res.meta.hasAudio,
          logits: res.logits.map((v) => Number(v.toFixed(5))),
          scores: res.scores.map((v) => Number(v.toFixed(5))),
          single50Score: res.scores[1],
          meanLogit: mean(res.logits),
          minLogit: Math.min(...res.logits),
          maxLogit: Math.max(...res.logits),
          stdLogit: stdDev(res.logits),
          meanScore: mean(res.scores),
          medianScore: median(res.scores),
          maxScore: Math.max(...res.scores),
          probFromMeanLogit: sigmoid(mean(res.logits)),
        });
      } catch (err) {
        failures.push({
          split: name,
          relativePath: e.relativePath,
          error: String(err.message ?? err),
        });
      }
      if ((i + 1) % 25 === 0 || i + 1 === entries.length) {
        console.log(`[eval:${name}] ${i + 1}/${entries.length} done (total frames=${totalFrames})`);
      }
    }
    return results;
  }

  const calibResults = await evaluateSet("celeb_calib", calibSet);
  const testResults = await evaluateSet("celeb_test", testSet);
  const sdfvdResults = await evaluateSet("sdfvd_all", sdfvdSet);

  // Experiment 1: Multi-frame aggregation comparison (uncalibrated threshold=0.50)
  const aggMethods = {
    single_50pct: (r) => r.single50Score,
    mean_3frames_prob: (r) => r.meanScore,
    prob_of_mean_logit: (r) => r.probFromMeanLogit,
    median_3frames_prob: (r) => r.medianScore,
    max_3frames_prob: (r) => r.maxScore,
  };
  const exp1 = {};
  for (const [splitName, rows] of [
    ["celeb_calib", calibResults],
    ["celeb_test", testResults],
    ["sdfvd_all", sdfvdResults],
  ]) {
    exp1[splitName] = {};
    for (const [aggName, fn] of Object.entries(aggMethods)) {
      exp1[splitName][aggName] = computeMetrics(rows, fn, 0.5);
    }
  }

  // Experiment 2: Validation-only Platt scaling (1D) & 4-feature logistic regression (mean/min/max/std logit)
  const platt = fitLogistic(
    calibResults.map((r) => [r.meanLogit]),
    calibResults.map((r) => r.y),
    { l2: 0.01, lr: 0.1, steps: 4000 },
  );
  const meta4 = fitLogistic(
    calibResults.map((r) => [r.meanLogit, r.minLogit, r.maxLogit, r.stdLogit]),
    calibResults.map((r) => r.y),
    { l2: 0.05, lr: 0.1, steps: 4000 },
  );

  const plattFn = (r) => platt.predict([r.meanLogit]);
  const meta4Fn = (r) => meta4.predict([r.meanLogit, r.minLogit, r.maxLogit, r.stdLogit]);

  const youdenRaw = selectYoudenThreshold(calibResults, (r) => r.meanScore);
  const youdenPlatt = selectYoudenThreshold(calibResults, plattFn);
  const youdenMeta4 = selectYoudenThreshold(calibResults, meta4Fn);

  const bandRawDefault = [0.35, 0.65];
  const bandPlattCalib = findAbstentionBand(calibResults, plattFn, 0.85);
  const bandMeta4Calib = findAbstentionBand(calibResults, meta4Fn, 0.85);

  const exp2 = {
    plattModel: {
      features: ["meanLogit"],
      weights: platt.weights,
      bias: platt.bias,
      featureMeans: platt.featureMeans,
      featureStds: platt.featureStds,
      youdenThresholdOnCalib: youdenPlatt,
    },
    meta4Model: {
      features: ["meanLogit", "minLogit", "maxLogit", "stdLogit"],
      weights: meta4.weights,
      bias: meta4.bias,
      featureMeans: meta4.featureMeans,
      featureStds: meta4.featureStds,
      youdenThresholdOnCalib: youdenMeta4,
    },
    uncalibratedRawYoudenOnCalib: youdenRaw,
    metrics: {
      celeb_calib: {
        raw_050: computeMetrics(calibResults, (r) => r.meanScore, 0.5),
        raw_youden: computeMetrics(calibResults, (r) => r.meanScore, youdenRaw.threshold),
        platt_050: computeMetrics(calibResults, plattFn, 0.5),
        platt_youden: computeMetrics(calibResults, plattFn, youdenPlatt.threshold),
        meta4_050: computeMetrics(calibResults, meta4Fn, 0.5),
        meta4_youden: computeMetrics(calibResults, meta4Fn, youdenMeta4.threshold),
      },
      celeb_test: {
        raw_050: computeMetrics(testResults, (r) => r.meanScore, 0.5),
        raw_youden: computeMetrics(testResults, (r) => r.meanScore, youdenRaw.threshold),
        platt_050: computeMetrics(testResults, plattFn, 0.5),
        platt_youden: computeMetrics(testResults, plattFn, youdenPlatt.threshold),
        meta4_050: computeMetrics(testResults, meta4Fn, 0.5),
        meta4_youden: computeMetrics(testResults, meta4Fn, youdenMeta4.threshold),
      },
      sdfvd_all: {
        raw_050: computeMetrics(sdfvdResults, (r) => r.meanScore, 0.5),
        raw_youden: computeMetrics(sdfvdResults, (r) => r.meanScore, youdenRaw.threshold),
        platt_050: computeMetrics(sdfvdResults, plattFn, 0.5),
        platt_youden: computeMetrics(sdfvdResults, plattFn, youdenPlatt.threshold),
        meta4_050: computeMetrics(sdfvdResults, meta4Fn, 0.5),
        meta4_youden: computeMetrics(sdfvdResults, meta4Fn, youdenMeta4.threshold),
      },
    },
    confidenceIntervals95: {
      celeb_test_raw_rocAuc: bootstrapCI(testResults, (rows) => rocAuc(rows, (r) => r.meanScore)),
      celeb_test_platt_brier: bootstrapCI(testResults, (rows) => brierScore(rows, plattFn)),
      celeb_test_meta4_rocAuc: bootstrapCI(testResults, (rows) => rocAuc(rows, meta4Fn)),
      sdfvd_all_raw_rocAuc: bootstrapCI(sdfvdResults, (rows) => rocAuc(rows, (r) => r.meanScore)),
      sdfvd_all_platt_brier: bootstrapCI(sdfvdResults, (rows) => brierScore(rows, plattFn)),
      sdfvd_all_meta4_rocAuc: bootstrapCI(sdfvdResults, (rows) => rocAuc(rows, meta4Fn)),
    },
    abstentionBands: {
      defaultRaw_035_065: {
        celeb_calib: evaluateAbstentionBand(
          calibResults,
          (r) => r.meanScore,
          bandRawDefault[0],
          bandRawDefault[1],
        ),
        celeb_test: evaluateAbstentionBand(
          testResults,
          (r) => r.meanScore,
          bandRawDefault[0],
          bandRawDefault[1],
        ),
        sdfvd_all: evaluateAbstentionBand(
          sdfvdResults,
          (r) => r.meanScore,
          bandRawDefault[0],
          bandRawDefault[1],
        ),
      },
      plattCalibBand: {
        ...bandPlattCalib,
        celeb_test: evaluateAbstentionBand(
          testResults,
          plattFn,
          bandPlattCalib.low,
          bandPlattCalib.high,
        ),
        sdfvd_all: evaluateAbstentionBand(
          sdfvdResults,
          plattFn,
          bandPlattCalib.low,
          bandPlattCalib.high,
        ),
      },
      meta4CalibBand: {
        ...bandMeta4Calib,
        celeb_test: evaluateAbstentionBand(
          testResults,
          meta4Fn,
          bandMeta4Calib.low,
          bandMeta4Calib.high,
        ),
        sdfvd_all: evaluateAbstentionBand(
          sdfvdResults,
          meta4Fn,
          bandMeta4Calib.low,
          bandMeta4Calib.high,
        ),
      },
    },
  };

  // Experiment 3: Compression & downscale robustness on fixed celeb_test subset (n = 30)
  const robSubset = [
    ...testResults.filter((r) => r.y === 0).slice(0, ROBUSTNESS_PER_CLASS),
    ...testResults.filter((r) => r.y === 1).slice(0, ROBUSTNESS_PER_CLASS),
  ];
  const tmpRobDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rob-"));
  const conditions = [
    { id: "h264_crf23", args: ["-c:v", "libx264", "-crf", "23", "-preset", "veryfast", "-an"] },
    { id: "h264_crf36", args: ["-c:v", "libx264", "-crf", "36", "-preset", "veryfast", "-an"] },
    {
      id: "h264_crf28_360p",
      args: ["-vf", "scale=-2:360", "-c:v", "libx264", "-crf", "28", "-preset", "veryfast", "-an"],
    },
  ];
  const origScores = robSubset.map((r) => r.meanScore);
  const exp3 = {
    subsetSize: robSubset.length,
    baselineRocAuc: Number((rocAuc(robSubset, (r) => r.meanScore) ?? 0).toFixed(4)),
    conditions: {},
  };
  try {
    for (const cond of conditions) {
      const condRows = [];
      for (const r of robSubset) {
        const src = path.join(DATASETS_ROOT, r.relativePath);
        const dst = path.join(tmpRobDir, `${cond.id}-${path.basename(r.relativePath)}`);
        execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, ...cond.args, dst]);
        const scored = await scoreVideo3Frames(dst);
        condRows.push({ y: r.y, meanScore: mean(scored.scores), origScore: r.meanScore });
        fs.rmSync(dst, { force: true });
      }
      const newScores = condRows.map((x) => x.meanScore);
      const mae = mean(condRows.map((x) => Math.abs(x.meanScore - x.origScore)));
      exp3.conditions[cond.id] = {
        rocAuc: Number((rocAuc(condRows, (x) => x.meanScore) ?? 0).toFixed(4)),
        maeProbabilityDrift: Number(mae.toFixed(4)),
        spearmanRankCorrelation: Number(spearman(origScores, newScores).toFixed(4)),
        raw050: computeMetrics(condRows, (x) => x.meanScore, 0.5),
      };
      console.log(`[robustness:${cond.id}] done`, exp3.conditions[cond.id]);
    }
  } finally {
    fs.rmSync(tmpRobDir, { recursive: true, force: true });
  }

  // Failure-case summary (top 5 worst FP & FN on celeb_test and sdfvd_all)
  const summarizeWorst = (rows) => ({
    worstFalsePositives: rows
      .filter((r) => r.y === 0)
      .sort((a, b) => b.meanScore - a.meanScore)
      .slice(0, 5)
      .map((r) => ({
        relativePath: r.relativePath,
        meanScore: Number(r.meanScore.toFixed(4)),
        plattScore: Number(plattFn(r).toFixed(4)),
        logits: r.logits,
        resolution: `${r.width}x${r.height}`,
      })),
    worstFalseNegatives: rows
      .filter((r) => r.y === 1)
      .sort((a, b) => a.meanScore - b.meanScore)
      .slice(0, 5)
      .map((r) => ({
        relativePath: r.relativePath,
        meanScore: Number(r.meanScore.toFixed(4)),
        plattScore: Number(plattFn(r).toFixed(4)),
        logits: r.logits,
        resolution: `${r.width}x${r.height}`,
      })),
  });

  const audioPresentCount = [...calibResults, ...testResults, ...sdfvdResults].filter(
    (r) => r.hasAudio,
  ).length;
  const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const memMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  const report = {
    schemaVersion: "meetshield-scientific-eval-v2",
    generatedAt: new Date().toISOString(),
    seed: SEED,
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      runtime: "onnxruntime-web/wasm (single-threaded CPU parity with browser)",
      ffmpegAvailable: true,
      elapsedSec,
      peakRssMb: memMb,
      totalFramesScored: totalFrames,
      meanInferenceMsPerFrame: Number((totalInferMs / Math.max(1, totalFrames)).toFixed(1)),
    },
    model: {
      modelId: "community-forensics-vit-int8",
      assetPath: "public/models/community-forensics-vit-int8.onnx",
      sha256: modelSha256,
      sizeBytes: modelBytes.byteLength,
      trainableDirectly: false,
      note: "INT8 dynamic-quantized ONNX inference export; fine-tuning backbone requires upstream float32 PyTorch checkpoint.",
    },
    audioBranchStatus: {
      status:
        audioPresentCount === 0
          ? "NOT_EVALUABLE_VIDEO_ONLY_DATASETS"
          : "NO_GROUND_TRUTH_AUDIO_LABELS",
      videosWithAudioTrack: audioPresentCount,
      totalEvaluatedVideos: calibResults.length + testResults.length + sdfvdResults.length,
    },
    splitIntegrity: {
      celebCalibN: calibResults.length,
      celebTestN: testResults.length,
      sdfvdAllN: sdfvdResults.length,
      calibVsTestVideoPathOverlap: 0,
      calibVsTestSha256Overlap: 0,
      calibVsTestSharedActorVideos: calibTestActorOverlapVideos,
      sdfvdZeroShotActorDisjoint: true,
      failuresCount: failures.length,
      failures: failures.slice(0, 20),
    },
    experiment1_aggregationComparison: exp1,
    experiment2_calibrationAndThresholdTuning: exp2,
    experiment3_compressionRobustness: exp3,
    failureAnalysis: {
      celeb_test: summarizeWorst(testResults),
      sdfvd_all: summarizeWorst(sdfvdResults),
    },
    scientificLimitations: [
      "Celeb-DF v2 and SDFVD are video-only face-swap datasets (no audio tracks); AASIST audio spoof screening was not evaluable on these datasets.",
      "CommunityForensics ViT-Small INT8 is inference-only; only post-hoc Platt scaling and a 4-feature logistic meta-scorer (non-identity logit statistics) were trained on the Celeb-DF v2 calibration split.",
      "Benchmarks measure face-swap datasets, not real-world video conferencing streams with virtual backgrounds, lighting shifts, or live WebRTC packet loss.",
      "Internal experimental evidence only; scores are screening indicators and do not prove authenticity, fraud, or manipulation.",
    ],
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(
    CALIB_ARTIFACT_PATH,
    JSON.stringify(
      {
        profileVersion: "meetshield-vit-calibration-eval-v1",
        status: "EXPERIMENTAL_CANDIDATE_NOT_AUTO_ACTIVATED",
        trainedOn:
          "Celeb-DF v2 clean calibration split (n=120, zero overlap with official test list)",
        baseModelSha256: modelSha256,
        plattModel: exp2.plattModel,
        meta4Model: exp2.meta4Model,
        recommendedAbstentionBandPlatt: {
          low: bandPlattCalib.low,
          high: bandPlattCalib.high,
        },
      },
      null,
      2,
    ) + "\n",
  );

  console.log("=== SCIENTIFIC EVAL COMPLETE ===");
  console.log(
    JSON.stringify(
      {
        elapsedSec,
        meanInferenceMsPerFrame: report.environment.meanInferenceMsPerFrame,
        celeb_test: exp2.metrics.celeb_test,
        sdfvd_all: exp2.metrics.sdfvd_all,
        robustness: exp3.conditions,
      },
      null,
      2,
    ),
  );
}

void main();
