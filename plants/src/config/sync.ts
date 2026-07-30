/**
 * Configuration for cloud backup & sync (/v2/sync).
 *
 * Read lazily (not at import time) so tests and local runs can flip env vars
 * after the module graph is built — same pattern as config/ai.ts.
 */

export interface SyncConfig {
  /**
   * Max entities the server accepts in one check-in push. DynamoDB caps a
   * transaction at 100 items and a push is written as one transaction
   * (N entities + the sync-meta item), so this can never exceed 99.
   */
  maxPushEntities: number;
  /** Max serialised bytes for a single entity's payload. */
  maxEntityBytes: number;
  /**
   * Max serialised bytes for a whole push. DynamoDB's transaction payload
   * ceiling is 4 MB; stay under it so a legal push never fails on size.
   */
  maxPushBytes: number;
  /** Entities returned per pull page. */
  pullPageSize: number;
  /** Days a soft-deleted entity is kept before pruneTombstones may drop it. */
  tombstoneRetentionDays: number;
  /** Entitlement product required for sync (the paid backup feature). */
  entitlementProduct: string;
  /** S3 bucket for blobs. Empty ⇒ the blob endpoints report 503. */
  blobBucket: string;
  /** Lifetime of a presigned blob URL. */
  blobUrlTtlSeconds: number;
  /** Max blob size accepted by a presigned upload. */
  maxBlobBytes: number;
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function loadSyncConfig(): SyncConfig {
  return {
    maxPushEntities: intFromEnv('SYNC_MAX_PUSH_ENTITIES', 99, 1, 99),
    maxEntityBytes: intFromEnv('SYNC_MAX_ENTITY_BYTES', 256 * 1024, 1024, 380 * 1024),
    maxPushBytes: intFromEnv('SYNC_MAX_PUSH_BYTES', 3 * 1024 * 1024, 64 * 1024, 3.5 * 1024 * 1024),
    pullPageSize: intFromEnv('SYNC_PULL_PAGE_SIZE', 200, 1, 1000),
    tombstoneRetentionDays: intFromEnv('SYNC_TOMBSTONE_RETENTION_DAYS', 90, 7, 3650),
    entitlementProduct: process.env.SYNC_ENTITLEMENT_PRODUCT || 'plants-backup',
    blobBucket: process.env.SYNC_BLOB_BUCKET || '',
    blobUrlTtlSeconds: intFromEnv('SYNC_BLOB_URL_TTL_SECONDS', 900, 60, 3600),
    maxBlobBytes: intFromEnv('SYNC_MAX_BLOB_BYTES', 25 * 1024 * 1024, 1024, 200 * 1024 * 1024),
  };
}
