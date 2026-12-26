import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const outDir = path.resolve(process.cwd(), ".output", "cli");
await mkdir(outDir, { recursive: true });

await build({
  entryPoints: {
    worker: path.resolve(process.cwd(), "server", "worker.ts"),
    migrate: path.resolve(process.cwd(), "server", "cli", "migrate.ts"),
    backup: path.resolve(process.cwd(), "server", "cli", "backup.ts"),
  },
  outdir: outDir,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  outExtension: { ".js": ".mjs" },
  sourcemap: true,
  alias: {
    "@": path.resolve(process.cwd(), "src"),
  },
});

console.log("[MeetShield build:cli] Built .output/cli/{worker,migrate,backup}.mjs");
