import {
  createMeetShieldBackup,
  pruneExpiredBackups,
  verifyAndRestoreMeetShieldBackup,
} from "../backup/backup-manager";
import { closeDatabasePool, getDatabasePool } from "../db/pool";

async function main() {
  const command = process.argv[2] ?? "create";
  const pool = getDatabasePool();
  try {
    if (command === "create") {
      const manifest = await createMeetShieldBackup({ pool });
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    if (command === "restore") {
      const idx = process.argv.indexOf("--manifest");
      if (idx === -1 || !process.argv[idx + 1]) {
        console.error("Usage: backup restore --manifest <manifest.json>");
        process.exit(1);
      }
      const res = await verifyAndRestoreMeetShieldBackup({
        manifestPath: process.argv[idx + 1]!,
        pool,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (command === "prune") {
      const days = Number(process.argv[3] ?? 30);
      const removed = await pruneExpiredBackups(
        process.env["MEETSHIELD_BACKUP_ROOT"] ?? ".meetshield-backups",
        days,
      );
      console.log(JSON.stringify({ removed, retainDays: days }));
      return;
    }
    throw new Error(`Unknown backup command: ${command}`);
  } finally {
    await closeDatabasePool();
  }
}

void main().catch((err) => {
  console.error("[MeetShield backup] Failed:", err);
  process.exit(1);
});
