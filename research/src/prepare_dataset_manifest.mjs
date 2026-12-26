import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ALLOWED_LABELS = new Set(["REAL", "FAKE"]);
const ALLOWED_SPLITS = new Set(["train", "calib", "test"]);

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--manifest" && argv[i + 1]) args.manifest = argv[++i];
    else if (argv[i] === "--media-root" && argv[i + 1]) args.mediaRoot = argv[++i];
    else if (argv[i] === "--skip-ffprobe") args.skipFfprobe = true;
  }
  return args;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function probeMedia(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf8" },
  );
  if (res.error || res.status !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const video = (parsed.streams ?? []).find((s) => s.codec_type === "video");
    return {
      format: parsed.format?.format_name ?? null,
      durationSec: parsed.format?.duration ? Number(parsed.format.duration) : null,
      videoCodec: video?.codec_name ?? null,
      width: video?.width ?? null,
      height: video?.height ?? null,
    };
  } catch {
    return null;
  }
}

export function validateManifestEntries(entries, mediaRoot, { skipFfprobe = false } = {}) {
  const errors = [];
  const warnings = [];
  const shaBySplit = new Map();
  const groupBySplit = new Map();
  const seenIds = new Set();
  const counts = {
    total: 0,
    bySplit: { train: 0, calib: 0, test: 0 },
    byLabel: { REAL: 0, FAKE: 0 },
  };
  const duplicates = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    const rowNum = idx + 1;
    if (!entry || typeof entry !== "object") {
      errors.push(`Row ${rowNum}: entry must be a JSON object.`);
      continue;
    }
    const { id, relativePath, label, sourceGroup, split, dataset } = entry;
    if (!id || typeof id !== "string") errors.push(`Row ${rowNum}: missing id.`);
    else if (seenIds.has(id)) errors.push(`Row ${rowNum}: duplicate id "${id}".`);
    else seenIds.add(id);

    if (!relativePath || typeof relativePath !== "string") {
      errors.push(`Row ${rowNum}: missing relativePath.`);
      continue;
    }
    if (!ALLOWED_LABELS.has(label)) {
      errors.push(`Row ${rowNum}: invalid label "${String(label)}" (expected REAL or FAKE).`);
      continue;
    }
    if (!ALLOWED_SPLITS.has(split)) {
      errors.push(`Row ${rowNum}: invalid split "${String(split)}" (expected train/calib/test).`);
      continue;
    }
    if (!sourceGroup || typeof sourceGroup !== "string") {
      errors.push(`Row ${rowNum}: missing sourceGroup (required for leakage prevention).`);
      continue;
    }
    if (!dataset || typeof dataset !== "string") {
      warnings.push(`Row ${rowNum}: dataset name omitted.`);
    }

    const fullPath = path.resolve(mediaRoot, relativePath);
    if (!existsSync(fullPath)) {
      errors.push(`Row ${rowNum}: file not found: ${relativePath}`);
      continue;
    }
    const stat = statSync(fullPath);
    if (!stat.isFile() || stat.size === 0) {
      errors.push(`Row ${rowNum}: empty or non-file media: ${relativePath}`);
      continue;
    }

    const sha256 = sha256File(fullPath);
    const prevSplitForSha = shaBySplit.get(sha256);
    if (prevSplitForSha && prevSplitForSha !== split) {
      errors.push(
        `Row ${rowNum}: CROSS-SPLIT SHA-256 leakage for "${relativePath}" (${prevSplitForSha} vs ${split}).`,
      );
    } else if (prevSplitForSha) {
      duplicates.push({ id, relativePath, sha256 });
    } else {
      shaBySplit.set(sha256, split);
    }

    const prevSplitForGroup = groupBySplit.get(sourceGroup);
    if (prevSplitForGroup && prevSplitForGroup !== split) {
      errors.push(
        `Row ${rowNum}: CROSS-SPLIT sourceGroup leakage for "${sourceGroup}" (${prevSplitForGroup} vs ${split}).`,
      );
    } else {
      groupBySplit.set(sourceGroup, split);
    }

    if (!skipFfprobe) {
      const meta = probeMedia(fullPath);
      if (meta && meta.durationSec !== null && meta.durationSec <= 0) {
        warnings.push(`Row ${rowNum}: non-positive duration reported by ffprobe.`);
      }
    }

    counts.total += 1;
    counts.bySplit[split] += 1;
    counts.byLabel[label] += 1;
  }

  return {
    valid: errors.length === 0,
    counts,
    duplicateCount: duplicates.length,
    duplicates: duplicates.slice(0, 20),
    errors,
    warnings,
  };
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("prepare_dataset_manifest.mjs")
) {
  const args = parseArgs(process.argv);
  if (!args.manifest || !args.mediaRoot) {
    console.error(
      "Usage: node research/src/prepare_dataset_manifest.mjs --manifest <manifest.jsonl> --media-root <dir> [--skip-ffprobe]",
    );
    process.exit(1);
  }
  const raw = readFileSync(path.resolve(args.manifest), "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const report = validateManifestEntries(raw, path.resolve(args.mediaRoot), {
    skipFfprobe: Boolean(args.skipFfprobe),
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.valid ? 0 : 1);
}
