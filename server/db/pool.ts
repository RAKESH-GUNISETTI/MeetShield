import { existsSync, readFileSync } from "node:fs";
import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";
import type { UserRole } from "@/lib/rbac";

export type PgSslMode = "disable" | "require" | "verify-ca" | "verify-full";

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

export function isLocalhostDatabaseUrl(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function isPooledDatabaseUrl(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    if (host.includes("-pooler.") || host.includes(".pooler.")) return true;
    const pgbouncer = parsed.searchParams.get("pgbouncer")?.toLowerCase();
    const pooler = parsed.searchParams.get("pooler")?.toLowerCase();
    return pgbouncer === "true" || pgbouncer === "1" || pooler === "true" || pooler === "1";
  } catch {
    return false;
  }
}

function normalizeSslMode(raw: string | null | undefined): PgSslMode | null {
  const val = raw?.trim().toLowerCase();
  if (val === "disable" || val === "require" || val === "verify-ca" || val === "verify-full") {
    return val;
  }
  return null;
}

export function resolvePgSslMode(connectionString?: string): PgSslMode {
  const envMode = normalizeSslMode(process.env["PGSSLMODE"]);
  if (envMode) return envMode;

  if (connectionString) {
    try {
      const parsed = new URL(connectionString);
      const urlMode = normalizeSslMode(parsed.searchParams.get("sslmode"));
      if (urlMode) return urlMode;
    } catch {
      // Fall through to environment-based default.
    }
    if (process.env["NODE_ENV"] === "production" && !isLocalhostDatabaseUrl(connectionString)) {
      return "verify-full";
    }
  }

  return "disable";
}

function loadPgSslRootCert(): string | undefined {
  const raw = process.env["PGSSLROOTCERT"]?.trim();
  if (!raw) return undefined;
  if (raw.includes("BEGIN CERTIFICATE")) {
    return raw.replaceAll("\\n", "\n");
  }
  if (existsSync(raw)) {
    const contents = readFileSync(raw, "utf8").trim();
    if (contents.includes("BEGIN CERTIFICATE")) {
      return contents;
    }
  }
  return undefined;
}

export function buildPgSslConfig(
  connectionString: string,
): { rejectUnauthorized: boolean; ca?: string } | undefined {
  const mode = resolvePgSslMode(connectionString);
  if (mode === "disable") return undefined;
  const ca = loadPgSslRootCert();
  return {
    rejectUnauthorized: mode === "verify-full" || mode === "verify-ca",
    ...(ca ? { ca } : {}),
  };
}

function stripSslModeParam(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    if (!parsed.searchParams.has("sslmode")) return connectionString;
    parsed.searchParams.delete("sslmode");
    return parsed.toString();
  } catch {
    return connectionString;
  }
}

export function buildPgPoolConfig(
  connectionString: string,
  options: {
    max?: number;
    idleTimeoutMs?: number;
    statementTimeoutMs?: number;
    connectionTimeoutMs?: number;
    allowExitOnIdle?: boolean;
  } = {},
): PoolConfig {
  const diag = getPoolDiagnostics(connectionString);
  const ssl = buildPgSslConfig(connectionString);
  const pooled = isPooledDatabaseUrl(connectionString);
  const timeoutMs = options.statementTimeoutMs ?? diag.statementTimeoutMs;

  return {
    // Strip URL sslmode once resolved into explicit `ssl` so pg-connection-string
    // cannot override PGSSLMODE or emit misleading sslmode alias warnings.
    connectionString: ssl ? stripSslModeParam(connectionString) : connectionString,
    max: options.max ?? diag.maxConnections,
    idleTimeoutMillis: options.idleTimeoutMs ?? diag.idleTimeoutMs,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    // Neon/PgBouncer transaction pooling rejects or warns on unsupported startup parameters;
    // enforce client-side query_timeout on pooled endpoints and startup statement_timeout on direct.
    ...(pooled ? { query_timeout: timeoutMs } : { statement_timeout: timeoutMs }),
    allowExitOnIdle: options.allowExitOnIdle ?? diag.serverlessMode,
    ...(ssl ? { ssl } : {}),
  };
}

export function getPoolDiagnostics(connectionString?: string): {
  serverlessMode: boolean;
  maxConnections: number;
  idleTimeoutMs: number;
  statementTimeoutMs: number;
  sslMode: PgSslMode;
  pooledEndpoint: boolean;
} {
  const serverlessMode = isServerlessRuntime();
  const effectiveUrl = connectionString ?? process.env["DATABASE_URL"]?.trim();
  return {
    serverlessMode,
    // Keep serverless pool compact (2) so concurrent route loaders inside one warm instance
    // (e.g., case-detail + case-vault) do not serialize behind a single pooled connection.
    maxConnections: Number(process.env["PG_POOL_MAX"] ?? (serverlessMode ? 2 : 12)),
    idleTimeoutMs: Number(process.env["PG_IDLE_TIMEOUT_MS"] ?? (serverlessMode ? 5_000 : 30_000)),
    statementTimeoutMs: Number(process.env["PG_STATEMENT_TIMEOUT_MS"] ?? 15_000),
    sslMode: resolvePgSslMode(effectiveUrl),
    pooledEndpoint: effectiveUrl ? isPooledDatabaseUrl(effectiveUrl) : false,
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
    const pool = new Pool(buildPgPoolConfig(connectionString));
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
    const expressions: string[] = [
      `pg_catalog.set_config('app.current_user_id', $1, true)`,
      `pg_catalog.set_config('app.current_user_role', $2, true)`,
    ];
    if (params.allowStatusTransition) {
      expressions.push(`pg_catalog.set_config('app.allow_status_transition', 'true', true)`);
    }
    if (params.allowRoleAdminWrite) {
      expressions.push(`pg_catalog.set_config('app.allow_role_admin_write', 'true', true)`);
    }
    if (params.bypassRls) {
      expressions.push(`pg_catalog.set_config('app.bypass_rls', 'true', true)`);
    }
    await client.query(`SELECT ${expressions.join(", ")}`, [params.userId, params.role]);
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
    await client.query(
      `SELECT pg_catalog.set_config('app.bypass_rls', 'true', true), pg_catalog.set_config('app.allow_status_transition', 'true', true)`,
    );
    return fn(client);
  }, pool);
}

export type { PoolClient };
