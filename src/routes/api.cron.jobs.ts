import { timingSafeEqual } from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";

function verifyCronBearer(request: Request): "unconfigured" | "unauthorized" | "authorized" {
  // Support MEETSHIELD_CRON_SECRET (primary) or Vercel Cron's native CRON_SECRET.
  const configured =
    process.env["MEETSHIELD_CRON_SECRET"]?.trim() || process.env["CRON_SECRET"]?.trim() || "";
  if (!configured) return "unconfigured";

  const authHeader = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return "unauthorized";
  const provided = authHeader.slice(prefix.length).trim();
  if (!provided) return "unauthorized";

  const expectedBuf = Buffer.from(configured, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return "unauthorized";
  return timingSafeEqual(expectedBuf, providedBuf) ? "authorized" : "unauthorized";
}

async function handleCronSweep(request: Request): Promise<Response> {
  const authState = verifyCronBearer(request);
  if (authState === "unconfigured") {
    return new Response(
      JSON.stringify({
        error: "Scheduled job endpoint is disabled until MEETSHIELD_CRON_SECRET is configured.",
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  }
  if (authState === "unauthorized") {
    return new Response(JSON.stringify({ error: "Unauthorized." }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  try {
    const { runBoundedJobSweep } = await import("../../server/jobs/job-queue");
    const maxJobs = Math.max(1, Math.min(20, Number(process.env["MEETSHIELD_CRON_MAX_JOBS"] ?? 5)));
    const maxDurationMs = Math.max(
      1_000,
      Math.min(50_000, Number(process.env["MEETSHIELD_CRON_MAX_DURATION_MS"] ?? 8_000)),
    );
    const result = await runBoundedJobSweep({ maxJobs, maxDurationMs });
    return new Response(JSON.stringify({ ok: true, ...result }), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch (error) {
    console.error("[MeetShield cron job sweep failed]", error);
    const safeError =
      process.env["NODE_ENV"] === "production"
        ? "Bounded job sweep failed."
        : error instanceof Error
          ? error.message
          : "Bounded job sweep failed.";
    return new Response(
      JSON.stringify({
        ok: false,
        error: safeError,
      }),
      { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }
}

export const Route = createFileRoute("/api/cron/jobs")({
  server: {
    handlers: {
      GET: ({ request }) => handleCronSweep(request),
      POST: ({ request }) => handleCronSweep(request),
    },
  },
});
