import { spawnSync } from "node:child_process";
import path from "node:path";

const target = process.argv[2];
const validTargets = new Set(["worker", "migrate", "backup"]);
if (!target || !validTargets.has(target)) {
  console.error("Usage: node scripts/run-cli.mjs <worker|migrate|backup> [...args]");
  process.exit(1);
}

const buildRes = spawnSync(process.execPath, ["scripts/build-server-cli.mjs"], {
  stdio: "inherit",
});
if ((buildRes.status ?? 1) !== 0) {
  process.exit(buildRes.status ?? 1);
}

const entry = path.resolve(process.cwd(), ".output", "cli", `${target}.mjs`);
const runRes = spawnSync(process.execPath, [entry, ...process.argv.slice(3)], {
  stdio: "inherit",
});
process.exit(runRes.status ?? 1);
