import { spawnSync } from "node:child_process";

const env = {
  ...process.env,
  NITRO_PRESET: process.env["NITRO_PRESET"] || "node-server",
};

const viteBin = process.platform === "win32" ? "npx.cmd" : "npx";
const buildRes = spawnSync(viteBin, ["vite", "build"], {
  stdio: "inherit",
  env,
  shell: process.platform === "win32",
});

if ((buildRes.status ?? 1) !== 0) {
  process.exit(buildRes.status ?? 1);
}

const cliRes = spawnSync(process.execPath, ["scripts/build-server-cli.mjs"], {
  stdio: "inherit",
  env,
});

process.exit(cliRes.status ?? 1);
