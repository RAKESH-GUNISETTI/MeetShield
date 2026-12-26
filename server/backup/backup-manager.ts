import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { getDatabasePool, withSystemTransaction, type DbPoolLike } from "../db/pool";
import { applyMigrations } from "../db/migrator";

const BACKUP_FORMAT_VERSION = "meetshield-backup-v2" as const;

const DOMAIN_TABLES_EXPORT_ORDER = [
  "user",
  "profiles",
  "cases",
  "forensic_reports",
  "evidence_metadata_records",
  "review_decisions",
  "retention_policies",
  "media_assets",
  "audit_events",
  "background_jobs",
] as const;

export interface BackupArtifactBlobRecord {
  storageKey: string;
  ownerId: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  base64: string;
}

export interface BackupPayload {
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  createdAtIso: string;
  tables: Record<string, unknown[]>;
  artifactBlobs: BackupArtifactBlobRecord[];
}

export interface BackupArtifactManifest {
  backupId: string;
  createdAtIso: string;
  archivePath: string;
  manifestPath: string;
  encrypted: boolean;
  archiveSha256: string;
  tableCounts: Record<string, number>;
  storageFileCount: number;
}

export function defaultBackupRoot(): string {
  return path.resolve(
    process.env["MEETSHIELD_BACKUP_ROOT"]?.trim() ||
      path.join(process.cwd(), ".meetshield-backups"),
  );
}

function encryptBytes(plaintext: Uint8Array, passphrase: string): Uint8Array {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: [4B magic "MSB1"][16B salt][12B iv][16B gcm tag][ciphertext]
  return new Uint8Array(Buffer.concat([Buffer.from("MSB1", "ascii"), salt, iv, tag, encrypted]));
}

function decryptBytes(envelope: Uint8Array, passphrase: string): Uint8Array {
  const buf = Buffer.from(envelope);
  if (buf.subarray(0, 4).toString("ascii") !== "MSB1" || buf.length < 48) {
    throw new Error("Invalid encrypted MeetShield backup envelope.");
  }
  const salt = buf.subarray(4, 20);
  const iv = buf.subarray(20, 32);
  const tag = buf.subarray(32, 48);
  const ciphertext = buf.subarray(48);
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

/**
 * Exports all PostgreSQL domain tables plus retained `media_artifact_blobs` (BYTEA encoded
 * as SHA-256 verified base64) into a single optionally AES-256-GCM encrypted backup archive.
 */
export async function createMeetShieldBackup(
  options: {
    pool?: DbPoolLike;
    backupRoot?: string;
    passphrase?: string | null;
    // Retained optional parameter for callers that passed a storage adapter previously.
    storage?: unknown;
  } = {},
): Promise<BackupArtifactManifest> {
  const pool = options.pool ?? getDatabasePool();
  const backupRoot = path.resolve(options.backupRoot ?? defaultBackupRoot());
  const passphrase = options.passphrase ?? process.env["MEETSHIELD_BACKUP_PASSPHRASE"] ?? null;

  await mkdir(backupRoot, { recursive: true, mode: 0o700 });

  const tables: Record<string, unknown[]> = {};
  const tableCounts: Record<string, number> = {};
  const artifactBlobs: BackupArtifactBlobRecord[] = [];

  await withSystemTransaction(async (client) => {
    for (const table of DOMAIN_TABLES_EXPORT_ORDER) {
      const quoted = table === "user" ? `"user"` : table;
      const res = await client.query(`SELECT * FROM public.${quoted}`);
      tables[table] = res.rows;
      tableCounts[table] = res.rows.length;
    }

    const blobsRes = await client.query<{
      storage_key: string;
      owner_id: string;
      mime_type: string;
      size_bytes: string | number;
      sha256: string;
      content_bytea: Buffer | Uint8Array;
    }>(
      `SELECT storage_key, owner_id, mime_type, size_bytes, sha256, content_bytea
       FROM public.media_artifact_blobs
       ORDER BY created_at ASC`,
    );
    for (const row of blobsRes.rows) {
      const buf = Buffer.from(row.content_bytea);
      const actualSha = createHash("sha256").update(buf).digest("hex");
      if (actualSha !== row.sha256) {
        throw new Error(`Backup aborted: SHA-256 mismatch on blob ${row.storage_key}`);
      }
      artifactBlobs.push({
        storageKey: row.storage_key,
        ownerId: row.owner_id,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes),
        sha256: row.sha256,
        base64: buf.toString("base64"),
      });
    }
  }, pool);

  const createdAtIso = new Date().toISOString();
  const backupId = `backup-${createdAtIso.replace(/[:.]/g, "-")}`;

  const payload: BackupPayload = {
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAtIso,
    tables,
    artifactBlobs,
  };
  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Boolean(passphrase && passphrase.length >= 12);
  if (passphrase && !encrypted) {
    throw new Error("MEETSHIELD_BACKUP_PASSPHRASE must be at least 12 characters.");
  }

  const archiveBytes = encrypted && passphrase ? encryptBytes(jsonBytes, passphrase) : jsonBytes;
  const archiveName = encrypted ? `${backupId}.msbak.enc` : `${backupId}.msbak.json`;
  const archivePath = path.join(backupRoot, archiveName);
  const manifestPath = path.join(backupRoot, `${backupId}.manifest.json`);

  await writeFile(archivePath, archiveBytes, { mode: 0o600 });
  const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");

  const manifest: BackupArtifactManifest = {
    backupId,
    createdAtIso,
    archivePath,
    manifestPath,
    encrypted,
    archiveSha256,
    tableCounts,
    storageFileCount: artifactBlobs.length,
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

  return manifest;
}

export async function verifyAndRestoreMeetShieldBackup(options: {
  manifestPath: string;
  pool: DbPoolLike;
  passphrase?: string | null;
  // Retained optional parameter for callers that passed a storage adapter previously.
  storage?: unknown;
}): Promise<{ restoredTables: Record<string, number>; restoredFiles: number }> {
  const manifest = JSON.parse(
    await readFile(options.manifestPath, "utf8"),
  ) as BackupArtifactManifest;
  const archiveBytes = await readFile(manifest.archivePath);
  const actualSha = createHash("sha256").update(archiveBytes).digest("hex");
  if (actualSha !== manifest.archiveSha256) {
    throw new Error("Backup archive SHA-256 verification failed.");
  }

  const passphrase = options.passphrase ?? process.env["MEETSHIELD_BACKUP_PASSPHRASE"] ?? null;
  const plaintext = manifest.encrypted
    ? (() => {
        if (!passphrase) {
          throw new Error("Backup is encrypted; provide MEETSHIELD_BACKUP_PASSPHRASE to restore.");
        }
        return decryptBytes(archiveBytes, passphrase);
      })()
    : archiveBytes;

  const payload = JSON.parse(Buffer.from(plaintext).toString("utf8")) as BackupPayload;
  if (payload.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`Unsupported backup format version: ${String(payload.formatVersion)}`);
  }

  await applyMigrations(options.pool);

  const restoredTables: Record<string, number> = {};
  let restoredFiles = 0;

  await withSystemTransaction(async (client) => {
    await client.query(`SELECT pg_catalog.set_config('app.allow_role_admin_write', 'true', true)`);
    for (const table of DOMAIN_TABLES_EXPORT_ORDER) {
      const rows = payload.tables[table] ?? [];
      restoredTables[table] = 0;
      if (rows.length === 0) continue;

      const columns = Object.keys(rows[0] as Record<string, unknown>);
      const quotedTable = table === "user" ? `"user"` : table;
      const quotedCols = columns.map((c) => `"${c}"`).join(", ");
      const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(", ");

      for (const row of rows as Record<string, unknown>[]) {
        const values = columns.map((col) => {
          const val = row[col];
          if (val !== null && typeof val === "object" && !(val instanceof Date)) {
            return JSON.stringify(val);
          }
          return val;
        });
        await client.query(
          `INSERT INTO public.${quotedTable} (${quotedCols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        );
        restoredTables[table] = (restoredTables[table] ?? 0) + 1;
      }
    }

    for (const blob of payload.artifactBlobs ?? []) {
      const buf = Buffer.from(blob.base64, "base64");
      const fileSha = createHash("sha256").update(buf).digest("hex");
      if (fileSha !== blob.sha256) {
        throw new Error(`Restored artifact SHA-256 mismatch for ${blob.storageKey}`);
      }
      await client.query(
        `INSERT INTO public.media_artifact_blobs (
           storage_key, owner_id, content_bytea, size_bytes, sha256, mime_type
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (storage_key) DO NOTHING`,
        [blob.storageKey, blob.ownerId, buf, buf.byteLength, blob.sha256, blob.mimeType],
      );
      restoredFiles += 1;
    }
  }, options.pool);

  return { restoredTables, restoredFiles };
}

export async function pruneExpiredBackups(backupRoot: string, retainDays = 30): Promise<number> {
  const cutoff = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const entries = await readdir(backupRoot, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const p = path.join(backupRoot, entry.name);
    const info = await stat(p);
    if (info.mtimeMs < cutoff) {
      await rm(p, { force: true });
      removed += 1;
    }
  }
  return removed;
}
