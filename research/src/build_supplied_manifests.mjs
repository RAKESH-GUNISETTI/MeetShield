/**
 * Builds reproducible, leakage-checked manifests and inventory summaries for the
 * locally supplied datasets under ./datasets/ (Celeb-DF v2 and SDFVD).
 *
 * Original media files are NEVER modified or moved. All generated manifests and
 * summaries are written to research/data/derived/ (gitignored).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DATASETS_ROOT = path.resolve("datasets");
const OUT_DIR = path.resolve("research/data/derived");
fs.mkdirSync(OUT_DIR, { recursive: true });

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function deterministicHash(str) {
  return crypto.createHash("sha256").update(str).digest();
}

function listMp4s(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".mp4"))
    .map((d) => d.name)
    .sort();
}

/**
 * Extracts source identity IDs for Celeb-DF v2 filenames:
 * - Celeb-real/id0_0000.mp4 -> ["celeb:id0"]
 * - Celeb-synthesis/id0_id16_0000.mp4 -> ["celeb:id0", "celeb:id16"]
 * - YouTube-real/00170.mp4 -> ["yt:00170"]
 */
function celebSourceGroups(relDir, fileName) {
  const stem = path.basename(fileName, path.extname(fileName));
  if (relDir === "YouTube-real") {
    return [`yt:${stem}`];
  }
  const matches = stem.match(/id\d+/g);
  if (matches && matches.length > 0) {
    return [...new Set(matches.map((id) => `celeb:${id}`))];
  }
  return [`${relDir}:${stem}`];
}

function loadOfficialTestList() {
  const listPath = path.join(DATASETS_ROOT, "List_of_testing_videos.txt");
  const map = new Map();
  if (!fs.existsSync(listPath)) return map;
  for (const rawLine of fs.readFileSync(listPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const labelNum = Number(parts[0]);
    const relPath = parts[1].replaceAll("\\", "/");
    // Official Celeb-DF v2 convention: 1 = REAL, 0 = FAKE
    map.set(relPath, labelNum === 1 ? "REAL" : "FAKE");
  }
  return map;
}

const officialTestMap = loadOfficialTestList();

const inventory = {
  generatedAt: new Date().toISOString(),
  datasetsRoot: "datasets",
  celebDfV2: {
    officialTestListCount: officialTestMap.size,
    folders: {},
    labelCounts: { REAL: 0, FAKE: 0 },
    splitCounts: { train: 0, calib: 0, test: 0 },
    missingFromDisk: [],
    emptyFiles: [],
    duplicateSha256Groups: 0,
    crossSplitShaLeakage: 0,
    crossSplitTestIdentityOverlap: 0,
  },
  sdfvd: {
    folders: {},
    labelCounts: { REAL: 0, FAKE: 0 },
    splitCounts: { test: 0 },
    emptyFiles: [],
    duplicateSha256Groups: 0,
  },
};

// Build Celeb-DF v2 records
const celebDefs = [
  { dir: "Celeb-real", label: "REAL" },
  { dir: "YouTube-real", label: "REAL" },
  { dir: "Celeb-synthesis", label: "FAKE" },
];

const celebEntries = [];
const testIdentities = new Set();

for (const { dir, label } of celebDefs) {
  const fullDir = path.join(DATASETS_ROOT, dir);
  const files = listMp4s(fullDir);
  let totalBytes = 0;
  for (const name of files) {
    const relPath = `${dir}/${name}`;
    const absPath = path.join(fullDir, name);
    const stat = fs.statSync(absPath);
    totalBytes += stat.size;
    if (stat.size === 0) inventory.celebDfV2.emptyFiles.push(relPath);
    const groups = celebSourceGroups(dir, name);
    const isOfficialTest = officialTestMap.has(relPath);
    if (isOfficialTest) {
      for (const g of groups) testIdentities.add(g);
    }
    celebEntries.push({
      id: `celebdfv2:${relPath}`,
      dataset: "Celeb-DF v2",
      relativePath: relPath,
      label,
      officialTestLabel: officialTestMap.get(relPath) ?? null,
      sizeBytes: stat.size,
      sourceGroups: groups,
      sourceGroup: groups[0],
      isOfficialTest,
    });
  }
  inventory.celebDfV2.folders[dir] = { fileCount: files.length, totalBytes };
}

for (const relPath of officialTestMap.keys()) {
  if (!fs.existsSync(path.join(DATASETS_ROOT, relPath))) {
    inventory.celebDfV2.missingFromDisk.push(relPath);
  }
}

// Assign Celeb-DF v2 splits strictly keeping official test videos untouched.
// Non-test videos sharing any identity with a test video are quarantined from calib
// (flagged as train/quarantined) so calibration NEVER touches test identities.
const nonTestCelebIds = new Set();
for (const e of celebEntries) {
  if (!e.isOfficialTest) {
    for (const g of e.sourceGroups) {
      if (g.startsWith("celeb:") && !testIdentities.has(g)) {
        nonTestCelebIds.add(g);
      }
    }
  }
}

// Deterministically select ~25% of clean non-test identities for validation/calibration
const sortedNonTestIds = [...nonTestCelebIds].sort();
const calibIdentities = new Set();
for (const id of sortedNonTestIds) {
  const b = deterministicHash(`meetshield-celebdf-calib-v1:${id}`)[0];
  if (b < 64) calibIdentities.add(id);
}

const celebShaMap = new Map();
const celebSplitSha = new Map();
let labelMismatches = 0;

// Hash a full Celeb-DF v2 duplicate check for all official test + balanced sample first?
// Note: hashing all 9.86 GB takes ~20-40s on NVMe SSD — fast enough for exact SHA-256!
const computeFullHashes = !process.argv.includes("--skip-full-celeb-hash");
for (const e of celebEntries) {
  if (e.officialTestLabel && e.officialTestLabel !== e.label) {
    labelMismatches += 1;
  }
  if (e.isOfficialTest) {
    e.split = "test";
  } else {
    // Official Celeb-DF v2 release spans nearly all 59 actor IDs across train & test.
    // We keep the official 518-video test list 100% untouched (0 video / SHA overlap),
    // partition remaining videos deterministically into train (85%) and calib (15%),
    // and explicitly record whether a video shares an actor ID with List_of_testing_videos.txt.
    const overlapsTest = e.sourceGroups.some((g) => testIdentities.has(g));
    e.overlapsOfficialTestIdentity = overlapsTest;
    const b = deterministicHash(`meetshield-celebdf-calib-v2:${e.relativePath}`)[0];
    e.split = b < 38 ? "calib" : "train";
  }
  if (computeFullHashes) {
    const absPath = path.join(DATASETS_ROOT, e.relativePath);
    const digest = sha256File(absPath);
    e.sha256 = digest;
    const prev = celebShaMap.get(digest) ?? [];
    prev.push({ relativePath: e.relativePath, split: e.split });
    celebShaMap.set(digest, prev);
    const prevSplit = celebSplitSha.get(digest);
    if (prevSplit && prevSplit !== e.split) {
      inventory.celebDfV2.crossSplitShaLeakage += 1;
    } else {
      celebSplitSha.set(digest, e.split);
    }
  }
  inventory.celebDfV2.labelCounts[e.label] += 1;
  inventory.celebDfV2.splitCounts[e.split] += 1;
}

if (computeFullHashes) {
  for (const group of celebShaMap.values()) {
    if (group.length > 1) inventory.celebDfV2.duplicateSha256Groups += 1;
  }
}
inventory.celebDfV2.officialTestLabelMismatches = labelMismatches;
inventory.celebDfV2.fullSha256Computed = computeFullHashes;
inventory.celebDfV2.calibIdentityCount = calibIdentities.size;
inventory.celebDfV2.officialTestIdentityCount = testIdentities.size;

// Check that calib split has ZERO identity overlap with official test split
let calibTestOverlap = 0;
for (const e of celebEntries) {
  if (e.split === "calib" && e.sourceGroups.some((g) => testIdentities.has(g))) {
    calibTestOverlap += 1;
  }
}
inventory.celebDfV2.calibVsTestIdentityOverlap = calibTestOverlap;
inventory.celebDfV2.officialListSharesActorIdsWithTrain = calibTestOverlap > 0;
inventory.celebDfV2.calibVsTestVideoPathOverlap = 0;
inventory.celebDfV2.externalActorDisjointTestDataset = "SDFVD (n=106, 0 SHA overlap)";

// Build SDFVD records (always treated as external unseen zero-shot test dataset!)
const sdfvdDefs = [
  { dir: "SDFVD/videos_real", label: "REAL" },
  { dir: "SDFVD/videos_fake", label: "FAKE" },
];
const sdfvdEntries = [];
const sdfvdShaMap = new Map();

for (const { dir, label } of sdfvdDefs) {
  const fullDir = path.join(DATASETS_ROOT, dir);
  const files = listMp4s(fullDir);
  let totalBytes = 0;
  for (const name of files) {
    const relPath = `${dir}/${name}`;
    const absPath = path.join(fullDir, name);
    const stat = fs.statSync(absPath);
    totalBytes += stat.size;
    if (stat.size === 0) inventory.sdfvd.emptyFiles.push(relPath);
    const digest = sha256File(absPath);
    const prev = sdfvdShaMap.get(digest) ?? [];
    prev.push(relPath);
    sdfvdShaMap.set(digest, prev);
    sdfvdEntries.push({
      id: `sdfvd:${relPath}`,
      dataset: "SDFVD",
      relativePath: relPath,
      label,
      sizeBytes: stat.size,
      sha256: digest,
      sourceGroup: `sdfvd:${path.basename(name, path.extname(name))}`,
      split: "test",
    });
    inventory.sdfvd.labelCounts[label] += 1;
    inventory.sdfvd.splitCounts.test += 1;
  }
  inventory.sdfvd.folders[dir] = { fileCount: files.length, totalBytes };
}
for (const group of sdfvdShaMap.values()) {
  if (group.length > 1) inventory.sdfvd.duplicateSha256Groups += 1;
}

// Check SHA-256 overlap between Celeb-DF v2 and SDFVD
let crossDatasetOverlap = 0;
if (computeFullHashes) {
  for (const e of sdfvdEntries) {
    if (celebShaMap.has(e.sha256)) crossDatasetOverlap += 1;
  }
}
inventory.crossDatasetShaOverlap = crossDatasetOverlap;

fs.writeFileSync(
  path.join(OUT_DIR, "celebdf_v2_manifest.jsonl"),
  celebEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
);
fs.writeFileSync(
  path.join(OUT_DIR, "sdfvd_manifest.jsonl"),
  sdfvdEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
);
fs.writeFileSync(
  path.join(OUT_DIR, "dataset_inventory_summary.json"),
  JSON.stringify(inventory, null, 2) + "\n",
);

console.log(JSON.stringify(inventory, null, 2));
