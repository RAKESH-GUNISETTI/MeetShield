import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import type { UserRole } from "@/lib/rbac";

export interface DbClientLike {
  query<T extends QueryResultRow = QueryResultRow>(
    sqlText: string,
    params?: readonly unknown[],
  ): Promise<Pick<QueryResult<T>, "rows" | "rowCount">>;
  exec?(sqlText: string): Promise<unknown>;
}

export interface DbPoolLike extends DbClientLike {
  connect(): Promise<DbClientLike & { release(): void }>;
  end(): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

let sharedPool: DbPoolLike | null = null;
let overridePool: DbPoolLike | null = null;

type GlobalWithPool = typeof globalThis & { __meetshieldPgPool?: DbPoolLike | null };

export function isServerlessRuntime(): boolean {
  return Boolean(
    process.env["VERCEL"] ||
    process.env["AWS_LAMBDA_FUNCTION_NAME"] ||
    process.env["MEETSHIELD_SERVERLESS"] === "true",
  );
}

export function getPoolDiagnostics(): {
  serverlessMode: boolean;
  maxConnections: number;
  idleTimeoutMs: number;
  statementTimeoutMs: number;
  sslMode: string;
} {
  const serverlessMode = isServerlessRuntime();
  return {
    serverlessMode,
    maxConnections: Number(process.env["PG_POOL_MAX"] ?? (serverlessMode ? 1 : 12)),
    idleTimeoutMs: Number(process.env["PG_IDLE_TIMEOUT_MS"] ?? (serverlessMode ? 5_000 : 30_000)),
    statementTimeoutMs: Number(process.env["PG_STATEMENT_TIMEOUT_MS"] ?? 15_000),
    sslMode: process.env["PGSSLMODE"]?.trim().toLowerCase() || "disable",
  };
}

/**
 * Allows automated integration tests (e.g., PGlite) to inject an isolated PostgreSQL runtime
 * without touching external servers. Never set in production.
 */
export function setTestDatabasePool(pool: DbPoolLike | null): void {
  overridePool = pool;
}

export function getDatabaseConnectionString(role: "app" | "admin" = "app"): string {
  const url =
    role === "admin"
      ? process.env["MEETSHIELD_MIGRATION_DATABASE_URL"] || process.env["DATABASE_URL"]
      : process.env["DATABASE_URL"];
  if (!url || !url.trim()) {
    throw new Error(
      role === "admin"
        ? "MEETSHIELD_MIGRATION_DATABASE_URL or DATABASE_URL is not configured."
        : "DATABASE_URL is not configured for PostgreSQL backend mode.",
    );
  }
  return url.trim();
}

export function getDatabasePool(): DbPoolLike {
  if (overridePool) return overridePool;
  const g = globalThis as GlobalWithPool;
  if (!sharedPool && g.__meetshieldPgPool) {
    sharedPool = g.__meetshieldPgPool;
  }
  if (!sharedPool) {
    const connectionString = getDatabaseConnectionString("app");
    const diag = getPoolDiagnostics();
    const caCert = process.env["PGSSLROOTCERT"]?.trim();
    const pool = new Pool({
      connectionString,
      max: diag.maxConnections,
      idleTimeoutMillis: diag.idleTimeoutMs,
      connectionTimeoutMillis: 10_000,
      statement_timeout: diag.statementTimeoutMs,
      allowExitOnIdle: diag.serverlessMode,
      ssl:
        diag.sslMode === "require" || diag.sslMode === "verify-full"
          ? {
              rejectUnauthorized: diag.sslMode === "verify-full",
              ...(caCert && caCert.includes("BEGIN CERTIFICATE") ? { ca: caCert } : {}),
            }
          : undefined,
    });
    pool.on("error", (err) => {
      console.error("[MeetShield PostgreSQL pool error]", err);
    });
    sharedPool = pool as unknown as DbPoolLike;
    g.__meetshieldPgPool = sharedPool;
  }
  return sharedPool;
}

export async function closeDatabasePool(): Promise<void> {
  const g = globalThis as GlobalWithPool;
  const current = sharedPool ?? g.__meetshieldPgPool ?? null;
  sharedPool = null;
  g.__meetshieldPgPool = null;
  if (current) {
    await current.end();
  }
}

export async function withTransaction<T>(
  fn: (client: DbClientLike) => Promise<T>,
  pool: DbPoolLike = getDatabasePool(),
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve original error if rollback itself fails after connection drop.
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Executes a transaction scoped to an authenticated user's identity and role so
 * PostgreSQL RLS and trigger guards apply as defense-in-depth alongside service checks.
 */
export async function withAuthenticatedTransaction<T>(
  params: {
    userId: string;
    role: UserRole;
    allowStatusTransition?: boolean;
    allowRoleAdminWrite?: boolean;
    bypassRls?: boolean;
  },
  fn: (client: DbClientLike) => Promise<T>,
  pool: DbPoolLike = getDatabasePool(),
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_catalog.set_config('app.current_user_id', $1, true)`, [
      params.userId,
    ]);
    await client.query(`SELECT pg_catalog.set_config('app.current_user_role', $1, true)`, [
      params.role,
    ]);
    if (params.allowStatusTransition) {
      await client.query(
        `SELECT pg_catalog.set_config('app.allow_status_transition', 'true', true)`,
      );
    }
    if (params.allowRoleAdminWrite) {
      await client.query(
        `SELECT pg_catalog.set_config('app.allow_role_admin_write', 'true', true)`,
      );
    }
    if (params.bypassRls) {
      await client.query(`SELECT pg_catalog.set_config('app.bypass_rls', 'true', true)`);
    }
    return fn(client);
  }, pool);
}

/**
 * Executes a privileged system transaction (background worker / reconciliation / migration).
 */
export async function withSystemTransaction<T>(
  fn: (client: DbClientLike) => Promise<T>,
  pool: DbPoolLike = getDatabasePool(),
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_catalog.set_config('app.bypass_rls', 'true', true)`);
    await client.query(`SELECT pg_catalog.set_config('app.allow_status_transition', 'true', true)`);
    return fn(client);
  }, pool);
}

export type { PoolClient };
