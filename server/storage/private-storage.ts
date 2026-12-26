import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { getDatabasePool, withSystemTransaction, type DbPoolLike } from "../db/pool";

/**
 * Hard ceiling enforced by Migration 0006 (`CHECK (size_bytes <= 10485760)`).
 * PostgreSQL `bytea` storage is reserved for explicitly retained, bounded artifacts
 * (for example, exported PDF reports or compact evidence summaries). Raw meeting media,
 * decoded video frames, audio buffers, embeddings, and identity data remain strictly
 * browser-local and are never persisted here.
 */
export const MAX_PG_ARTIFACT_BYTES = 10 * 1024 * 1024;

export interface StoredObjectInfo {
  storageBackend: "postgres_bytea";
  storageKey: string;
  sizeBytes: number;
  sha256: string;
}

export interface StorageAdapter {
  readonly backendId: "postgres_bytea";
  putObject(params: {
    userId: string;
    caseId: string;
    originalName: string;
    bytes: Uint8Array;
    mimeType?: string;
    maxBytes?: number;
  }): Promise<StoredObjectInfo>;
  putRawObject?(
    storageKey: string,
    bytes: Uint8Array,
    mimeType?: string,
    ownerId?: string,
  ): Promise<void>;
  readObject(storageKey: string): Promise<Uint8Array>;
  headObject(
    storageKey: string,
  ): Promise<{ exists: boolean; sizeBytes: number | null; sha256?: string | null }>;
  deleteObject(storageKey: string): Promise<boolean>;
  listObjectKeys?(prefix?: string): Promise<string[]>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

export function getMaxPgArtifactBytes(): number {
  const raw = Number(process.env["MEETSHIELD_MAX_ARTIFACT_BYTES"]);
  if (Number.isFinite(raw) && raw > 0 && raw <= MAX_PG_ARTIFACT_BYTES) {
    return Math.floor(raw);
  }
  return MAX_PG_ARTIFACT_BYTES;
}

export function sanitizeArtifactFilename(rawName: string): string {
  const base = path.basename(rawName.trim() || "artifact.bin");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  const clipped = cleaned.slice(0, 120) || "artifact.bin";
  if (clipped === "." || clipped === "..") return "artifact.bin";
  return clipped;
}

export function validateStorageKey(storageKey: string): {
  userSegment: string;
  caseSegment: string;
  fileSegment: string;
} {
  if (!storageKey || storageKey.includes("\0") || storageKey.includes("\\")) {
    throw new Error("Invalid private storage key.");
  }
  const parts = storageKey.split("/");
  if (parts.length !== 3) {
    throw new Error("Private storage key must use user/case/artifact structure.");
  }
  const [userSegment, caseSegment, fileSegment] = parts as [string, string, string];
  if (
    !SAFE_SEGMENT_RE.test(userSegment) ||
    userSegment === "." ||
    userSegment === ".." ||
    !UUID_RE.test(caseSegment) ||
    !SAFE_SEGMENT_RE.test(fileSegment) ||
    fileSegment === "." ||
    fileSegment === ".."
  ) {
    throw new Error("Private storage key failed path-traversal validation.");
  }
  return { userSegment, caseSegment, fileSegment };
}

export function buildOpaqueStorageKey(
  userId: string,
  caseId: string,
  originalName: string,
): string {
  if (!SAFE_SEGMENT_RE.test(userId) || !UUID_RE.test(caseId)) {
    throw new Error("Invalid user or case identifier for private storage.");
  }
  const safeName = sanitizeArtifactFilename(originalName);
  return `${userId}/${caseId}/${randomUUID()}-${safeName}`;
}

function assertUploadBounds(bytes: Uint8Array, maxBytes = getMaxPgArtifactBytes()): void {
  const hardLimit = Math.min(maxBytes, MAX_PG_ARTIFACT_BYTES);
  if (bytes.byteLength === 0) {
    throw new Error("Cannot store an empty artifact in PostgreSQL.");
  }
  if (bytes.byteLength > hardLimit) {
    throw new Error(`Artifact exceeds PostgreSQL private storage limit (${hardLimit} bytes).`);
  }
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Pure PostgreSQL BYTEA private artifact storage adapter.
 * Every blob lives inside `public.media_artifact_blobs` with FORCE RLS owner scoping,
 * SHA-256 verification on write and read, and atomic FK coupling to `public.media_assets`.
 */
export class PostgresByteaStorageAdapter implements StorageAdapter {
  readonly backendId = "postgres_bytea" as const;
  private readonly pool: DbPoolLike;

  constructor(pool: DbPoolLike = getDatabasePool()) {
    this.pool = pool;
  }

  /**
   * Computes a validated key and metadata without mutating the database yet, so
   * `retainExplicitMediaArtifact` can insert `media_assets` and `media_artifact_blobs`
   * atomically inside a single authenticated PostgreSQL transaction.
   */
  prepareObject(params: {
    userId: string;
    caseId: string;
    originalName: string;
    bytes: Uint8Array;
    mimeType?: string;
    maxBytes?: number;
  }): StoredObjectInfo & { mimeType: string; sha256: string } {
    assertUploadBounds(params.bytes, params.maxBytes ?? getMaxPgArtifactBytes());
    const storageKey = buildOpaqueStorageKey(params.userId, params.caseId, params.originalName);
    const sha256 = computeSha256Hex(params.bytes);
    return {
      storageBackend: "postgres_bytea",
      storageKey,
      sizeBytes: params.bytes.byteLength,
      sha256,
      mimeType: (params.mimeType || "application/octet-stream").slice(0, 120),
    };
  }

  async putObject(params: {
    userId: string;
    caseId: string;
    originalName: string;
    bytes: Uint8Array;
    mimeType?: string;
    maxBytes?: number;
  }): Promise<StoredObjectInfo> {
    const info = this.prepareObject(params);
    await this.putRawObject(info.storageKey, params.bytes, info.mimeType, params.userId);
    return {
      storageBackend: "postgres_bytea",
      storageKey: info.storageKey,
      sizeBytes: info.sizeBytes,
      sha256: info.sha256,
    };
  }

  async putRawObject(
    storageKey: string,
    bytes: Uint8Array,
    mimeType = "application/octet-stream",
    ownerId?: string,
  ): Promise<void> {
    const { userSegment } = validateStorageKey(storageKey);
    assertUploadBounds(bytes, MAX_PG_ARTIFACT_BYTES);
    const sha256 = computeSha256Hex(bytes);
    const resolvedOwner = ownerId?.trim() || userSegment;

    await withSystemTransaction(async (client) => {
      await client.query(
        `INSERT INTO public.media_artifact_blobs (
           storage_key, owner_id, content_bytea, size_bytes, sha256, mime_type
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (storage_key) DO UPDATE
         SET content_bytea = EXCLUDED.content_bytea,
             size_bytes = EXCLUDED.size_bytes,
             sha256 = EXCLUDED.sha256,
             mime_type = EXCLUDED.mime_type`,
        [
          storageKey,
          resolvedOwner,
          Buffer.from(bytes),
          bytes.byteLength,
          sha256,
          (mimeType || "application/octet-stream").slice(0, 120),
        ],
      );
    }, this.pool);
  }

  async readObject(storageKey: string): Promise<Uint8Array> {
    validateStorageKey(storageKey);
    return withSystemTransaction(async (client) => {
      const res = await client.query<{ content_bytea: Buffer | Uint8Array; sha256: string }>(
        `SELECT content_bytea, sha256
         FROM public.media_artifact_blobs
         WHERE storage_key = $1`,
        [storageKey],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error("Retained artifact blob not found in PostgreSQL.");
      }
      const bytes = new Uint8Array(row.content_bytea);
      const actualSha = computeSha256Hex(bytes);
      if (actualSha !== row.sha256) {
        throw new Error("Private artifact integrity verification failed: SHA-256 mismatch.");
      }
      return bytes;
    }, this.pool);
  }

  async headObject(
    storageKey: string,
  ): Promise<{ exists: boolean; sizeBytes: number | null; sha256: string | null }> {
    validateStorageKey(storageKey);
    return withSystemTransaction(async (client) => {
      const res = await client.query<{ size_bytes: string | number; sha256: string }>(
        `SELECT size_bytes, sha256
         FROM public.media_artifact_blobs
         WHERE storage_key = $1`,
        [storageKey],
      );
      const row = res.rows[0];
      if (!row) return { exists: false, sizeBytes: null, sha256: null };
      return { exists: true, sizeBytes: Number(row.size_bytes), sha256: row.sha256 };
    }, this.pool);
  }

  async deleteObject(storageKey: string): Promise<boolean> {
    validateStorageKey(storageKey);
    return withSystemTransaction(async (client) => {
      const res = await client.query(
        `DELETE FROM public.media_artifact_blobs WHERE storage_key = $1`,
        [storageKey],
      );
      return (res.rowCount ?? 0) > 0;
    }, this.pool);
  }

  async listObjectKeys(prefix = ""): Promise<string[]> {
    return withSystemTransaction(async (client) => {
      const res = prefix
        ? await client.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.media_artifact_blobs WHERE storage_key LIKE $1 ORDER BY storage_key ASC`,
            [`${prefix}%`],
          )
        : await client.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.media_artifact_blobs ORDER BY storage_key ASC`,
          );
      return res.rows.map((r) => r.storage_key);
    }, this.pool);
  }
}

export function getPrivateStorageAdapter(pool?: DbPoolLike): PostgresByteaStorageAdapter {
  return new PostgresByteaStorageAdapter(pool ?? getDatabasePool());
}
