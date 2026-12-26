import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () => {
        try {
          const [
            { getDatabasePool, getPoolDiagnostics },
            { getMaxPgArtifactBytes },
            { isEmailTransportConfigured },
            { isGoogleOAuthConfigured },
          ] = await Promise.all([
            import("../../server/db/pool"),
            import("../../server/storage/private-storage"),
            import("../../server/auth/email-transport"),
            import("../../server/auth/auth"),
          ]);
          const pool = getDatabasePool();
          await pool.query("SELECT 1");
          const poolDiag = getPoolDiagnostics();

          return new Response(
            JSON.stringify({
              ok: true,
              backend: "postgres",
              database: "ok",
              authConfigured:
                Boolean(process.env["BETTER_AUTH_SECRET"]?.trim()) ||
                process.env["NODE_ENV"] !== "production",
              googleOAuthConfigured: isGoogleOAuthConfigured(),
              emailRecoveryConfigured: isEmailTransportConfigured(),
              storageBackend: "postgres_bytea",
              storageConfigured: true,
              maxArtifactBytes: getMaxPgArtifactBytes(),
              serverlessMode: poolDiag.serverlessMode,
              poolMaxConnections: poolDiag.maxConnections,
              backgroundWorkerMode: poolDiag.serverlessMode
                ? "bounded_cron_sweep"
                : "daemon_or_cron",
              cronEndpointConfigured: Boolean(process.env["MEETSHIELD_CRON_SECRET"]?.trim()),
              retentionDeletionEnabled:
                process.env["MEETSHIELD_ENABLE_RETENTION_DELETION"] === "true",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        } catch (error) {
          return new Response(
            JSON.stringify({
              ok: false,
              backend: "postgres",
              error: error instanceof Error ? error.message : "Health check failed.",
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
      },
    },
  },
});
