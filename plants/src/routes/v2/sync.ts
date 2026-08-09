/**
 * /v2/sync — cloud backup & multi-device sync for paying users.
 *
 *   POST /v2/sync/checkin        — push local changes and/or pull remote ones
 *   GET  /v2/sync/changes        — pull only (first sync, background refresh)
 *   GET  /v2/sync/state          — current head, for diagnostics
 *   POST /v2/sync/blobs          — presigned upload slot for a photo
 *   GET  /v2/sync/blobs/:blobId  — presigned download URL
 *
 * The check-in contract in one paragraph: the client sends the server head it
 * last synced through. If that still matches, its changes are accepted and
 * stamped with the next versions. If the server has moved on (another device
 * pushed), the push is refused and the response carries the changes the client
 * is missing instead — the client merges, re-stamps its pending edits, and
 * checks in again. Full contract in docs/SYNC_API.md.
 *
 * Error envelope is always { "error": "..." }, plus a machine-readable "code"
 * on the conditions a client has to branch on:
 *   400 validation · 401 auth · 403 not entitled · 409 RESEED_REQUIRED ·
 *   413 PUSH_TOO_LARGE / ENTITY_TOO_LARGE / BLOB_TOO_LARGE ·
 *   503 BLOB_STORAGE_DISABLED.
 */
import { Router, Request, Response } from 'express';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import { loadSyncConfig } from '../../config/sync';
import { logger } from '../../config/logger';
import {
  ReseedRequiredError,
  applyPush,
  assertWatermarkServable,
  ensureSyncMeta,
  pullChanges,
} from '../../services/syncService';
import {
  parseBlobRequest,
  parseCheckinRequest,
  parsePullQuery,
} from '../../services/syncValidation';
import {
  ALLOWED_BLOB_CONTENT_TYPES,
  BlobNotFoundError,
  BlobStorageDisabledError,
  createDownloadUrl,
  createUploadSlot,
  isValidBlobId,
} from '../../services/blobService';

const router = Router();
router.use(cognitoAuthMiddleware);
// Sync is the paid feature. The gate is inert until ENFORCE_ENTITLEMENTS=true,
// so dev and existing environments keep working unchanged.
router.use(requireEntitlement(loadSyncConfig().entitlementProduct));

function reseedResponse(res: Response, err: ReseedRequiredError): Response {
  return res.status(409).json({ error: err.message, code: 'RESEED_REQUIRED', head: err.head });
}

// POST /checkin
router.post('/checkin', async (req: Request, res: Response) => {
  const config = loadSyncConfig();
  const parsed = parseCheckinRequest(req.body, config);
  if (!parsed.ok) {
    return res
      .status(parsed.status || 400)
      .json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
  }

  const { lastSyncedVersion, changes, deviceId } = parsed.value;

  try {
    const meta = await ensureSyncMeta(req.userId);
    assertWatermarkServable(meta, lastSyncedVersion);

    // Behind the server: send what they are missing and keep their push. They
    // merge, re-stamp their pending edits above the new head, and come back.
    if (lastSyncedVersion < meta.head) {
      const page = await pullChanges(req.userId, lastSyncedVersion, config.pullPageSize);
      return res.json({ ...page, pushApplied: false, reason: 'behind', applied: [] });
    }

    const result = await applyPush(req.userId, lastSyncedVersion, changes);

    if (result.status === 'behind') {
      // Another device won the race for this block of versions.
      const page = await pullChanges(req.userId, lastSyncedVersion, config.pullPageSize);
      logger.info('sync push lost the head race', { userId: req.userId, deviceId });
      return res.json({ ...page, pushApplied: false, reason: 'behind', applied: [] });
    }

    return res.json({
      head: result.head,
      changes: [],
      applied: result.applied,
      pushApplied: true,
    });
  } catch (err) {
    if (err instanceof ReseedRequiredError) return reseedResponse(res, err);
    logger.error('sync checkin failed', {
      userId: req.userId,
      deviceId,
      error: (err as Error).message,
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /changes
router.get('/changes', async (req: Request, res: Response) => {
  const config = loadSyncConfig();
  const parsed = parsePullQuery(req.query as Record<string, unknown>, config);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  try {
    const meta = await ensureSyncMeta(req.userId);
    assertWatermarkServable(meta, parsed.value.since);
    const page = await pullChanges(req.userId, parsed.value.since, parsed.value.limit);
    return res.json(page);
  } catch (err) {
    if (err instanceof ReseedRequiredError) return reseedResponse(res, err);
    logger.error('sync pull failed', { userId: req.userId, error: (err as Error).message });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /state
router.get('/state', async (req: Request, res: Response) => {
  try {
    const meta = await ensureSyncMeta(req.userId);
    return res.json({
      head: meta.head,
      oldestRetainedVersion: meta.oldestRetainedVersion,
      lastCheckinAt: meta.lastCheckinAt,
      limits: {
        maxPushEntities: loadSyncConfig().maxPushEntities,
        maxEntityBytes: loadSyncConfig().maxEntityBytes,
        pullPageSize: loadSyncConfig().pullPageSize,
      },
    });
  } catch (err) {
    logger.error('sync state failed', { userId: req.userId, error: (err as Error).message });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /blobs
router.post('/blobs', async (req: Request, res: Response) => {
  const config = loadSyncConfig();
  const parsed = parseBlobRequest(req.body, config, ALLOWED_BLOB_CONTENT_TYPES);
  if (!parsed.ok) {
    return res
      .status(parsed.status || 400)
      .json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
  }

  try {
    const slot = await createUploadSlot(
      req.userId,
      parsed.value.contentType,
      parsed.value.contentLength,
    );
    return res.status(201).json(slot);
  } catch (err) {
    if (err instanceof BlobStorageDisabledError) {
      return res.status(503).json({ error: err.message, code: 'BLOB_STORAGE_DISABLED' });
    }
    logger.error('blob upload slot failed', {
      userId: req.userId,
      error: (err as Error).message,
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /blobs/:blobId
router.get('/blobs/:blobId', async (req: Request, res: Response) => {
  if (!isValidBlobId(req.params.blobId)) {
    return res.status(400).json({ error: 'blobId must be a UUID issued by POST /v2/sync/blobs' });
  }

  try {
    const download = await createDownloadUrl(req.userId, req.params.blobId);
    return res.json(download);
  } catch (err) {
    if (err instanceof BlobStorageDisabledError) {
      return res.status(503).json({ error: err.message, code: 'BLOB_STORAGE_DISABLED' });
    }
    if (err instanceof BlobNotFoundError) {
      return res.status(404).json({ error: 'Blob not found' });
    }
    logger.error('blob download url failed', {
      userId: req.userId,
      error: (err as Error).message,
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
