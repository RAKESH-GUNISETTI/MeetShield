import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DbPoolLike } from "./pool";
import { withTransaction } from "./pool";

export interface MigrationRecord {
  version: string;
  name: string;
  checksumSha256: string;
  filePath: string;
  sql: string;
}

export interface MigrationRunResult {
  appliedVersions: string[];
  skippedVersions: string[];
  totalDiscovered: number;
}

export function defaultMigrationsDir(): string {
  return path.resolve(process.cwd(), "server", "db", "migrations");
}

export async function loadSqlMigrations(
  migrationsDir = defaultMigrationsDir(),
): Promise<MigrationRecord[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && /^\d+_.+\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const records: MigrationRecord[] = [];
  for (const fileName of sqlFiles) {
    const filePath = path.join(migrationsDir, fileName);
    const sql = await readFile(filePath, "utf8");
    const versionMatch = /^(\d+)_(.+)\.sql$/i.exec(fileName);
    if (!versionMatch) continue;
    const version = versionMatch[1]!;
    const name = versionMatch[2]!;
    const checksumSha256 = createHash("sha256").update(sql, "utf8").digest("hex");
    records.push({ version, name, checksumSha256, filePath, sql });
  }
  return records;
}

/**
 * Splits a multi-statement PostgreSQL script cleanly unless wrapped inside $$ function bodies.
 * Executing the entire file in `withTransaction` works natively for PostgreSQL DDL scripts.
 */
export async function applyMigrations(
  pool: DbPoolLike,
  migrationsDir = defaultMigrationsDir(),
): Promise<MigrationRunResult> {
  const migrations = await loadSqlMigrations(migrationsDir);
  if (migrations.length === 0) {
    throw new Error(`No SQL migration files found in ${migrationsDir}.`);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const existingResult = await pool.query<{
    version: string;
    checksum_sha256: string;
  }>("SELECT version, checksum_sha256 FROM public.schema_migrations ORDER BY version ASC");

  const appliedMap = new Map(existingResult.rows.map((r) => [r.version, r.checksum_sha256]));
  const appliedVersions: string[] = [];
  const skippedVersions: string[] = [];

  for (const migration of migrations) {
    const existingChecksum = appliedMap.get(migration.version);
    if (existingChecksum) {
      if (existingChecksum !== migration.checksumSha256) {
        throw new Error(
          `Migration checksum mismatch for version ${migration.version} (${migration.name}). Refusing to mutate already-applied migration history.`,
        );
      }
      skippedVersions.push(migration.version);
      continue;
    }

    await withTransaction(async (client) => {
      if (client.exec) {
        await client.exec(migration.sql);
      } else {
        await client.query(migration.sql);
      }
      await client.query(
        `INSERT INTO public.schema_migrations (version, name, checksum_sha256)
         VALUES ($1, $2, $3)`,
        [migration.version, migration.name, migration.checksumSha256],
      );
    }, pool);

    appliedVersions.push(migration.version);
  }

  return {
    appliedVersions,
    skippedVersions,
    totalDiscovered: migrations.length,
  };
}
