import { Pool } from "pg";
import { applyMigrations, loadSqlMigrations } from "../db/migrator";
import { getDatabaseConnectionString, getPoolDiagnostics } from "../db/pool";

function createMigrationPool(): Pool {
  const connectionString = getDatabaseConnectionString("admin");
  const diag = getPoolDiagnostics();
  const caCert = process.env["PGSSLROOTCERT"]?.trim();
  return new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 10_000,
    statement_timeout: diag.statementTimeoutMs,
    ssl:
      diag.sslMode === "require" || diag.sslMode === "verify-full"
        ? {
            rejectUnauthorized: diag.sslMode === "verify-full",
            ...(caCert && caCert.includes("BEGIN CERTIFICATE") ? { ca: caCert } : {}),
          }
        : undefined,
  });
}

async function main() {
  const mode = process.argv[2] ?? "up";
  const pool = createMigrationPool();
  try {
    if (mode === "status") {
      const files = await loadSqlMigrations();
      const applied = await pool
        .query<{ version: string; name: string; checksum_sha256: string; applied_at: string }>(
          "SELECT version, name, checksum_sha256, applied_at::text FROM public.schema_migrations ORDER BY version ASC",
        )
        .catch(() => ({ rows: [] }));
      console.log(
        JSON.stringify({ discovered: files.map((f) => f.version), applied: applied.rows }, null, 2),
      );
      return;
    }

    const result = await applyMigrations(pool);
    console.log("[MeetShield migrate] Complete:", JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error("[MeetShield migrate] Failed:", err);
  process.exit(1);
});
