import { closeDatabasePool, getDatabasePool } from "./db/pool";
import {
  enqueueBackgroundJob,
  processNextBackgroundJob,
  recoverStaleLocks,
} from "./jobs/job-queue";

const POLL_MS = Number(process.env["MEETSHIELD_WORKER_POLL_MS"] ?? 5_000);
const CONSISTENCY_INTERVAL_MS = Number(
  process.env["MEETSHIELD_STORAGE_AUDIT_INTERVAL_MS"] ?? 300_000,
);
const RETENTION_SCAN_INTERVAL_MS = Number(
  process.env["MEETSHIELD_RETENTION_SCAN_INTERVAL_MS"] ?? 60_000,
);

let stopping = false;
let wakeSleep: (() => void) | null = null;

function waitForNextPoll(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wakeSleep = null;
      resolve();
    }, ms);
    wakeSleep = () => {
      clearTimeout(timer);
      wakeSleep = null;
      resolve();
    };
  });
}

async function main() {
  const pool = getDatabasePool();
  const recovered = await recoverStaleLocks(300, pool);
  if (recovered > 0) {
    console.log(`[MeetShield worker] Recovered ${recovered} stale background job lock(s).`);
  }

  let lastConsistencyAt = 0;
  let lastRetentionScanAt = 0;

  console.log(
    `[MeetShield worker] Started (poll=${POLL_MS}ms, retentionDeletion=${process.env["MEETSHIELD_ENABLE_RETENTION_DELETION"] === "true"})`,
  );

  while (!stopping) {
    const now = Date.now();
    try {
      if (now - lastConsistencyAt >= CONSISTENCY_INTERVAL_MS) {
        const bucket = Math.floor(now / CONSISTENCY_INTERVAL_MS);
        await enqueueBackgroundJob(
          {
            jobType: "storage.consistency_check",
            idempotencyKey: `consistency:${bucket}`,
          },
          pool,
        );
        lastConsistencyAt = now;
      }

      if (now - lastRetentionScanAt >= RETENTION_SCAN_INTERVAL_MS) {
        const bucket = Math.floor(now / RETENTION_SCAN_INTERVAL_MS);
        await enqueueBackgroundJob(
          {
            jobType: "retention.expiry_scan",
            idempotencyKey: `expiry-scan:${bucket}`,
          },
          pool,
        );
        lastRetentionScanAt = now;
      }

      let res = await processNextBackgroundJob({ pool });
      while (res.processed && !stopping) {
        res = await processNextBackgroundJob({ pool });
      }
    } catch (error) {
      console.error("[MeetShield worker] Poll cycle error:", error);
    }

    if (!stopping) {
      await waitForNextPoll(POLL_MS);
    }
  }

  await closeDatabasePool();
  console.log("[MeetShield worker] Shutdown complete.");
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    wakeSleep?.();
  });
}

void main();
