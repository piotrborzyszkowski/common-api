/**
 * Request validation for /v2/sync. Pure — no AWS, no I/O — so the rules that
 * protect the write path are testable on their own.
 */
import { InboundChange } from './syncService';
import { SyncConfig } from '../config/sync';
import { validateEntityId, validateEntityType } from './syncTypes';

export interface CheckinRequest {
  lastSyncedVersion: number;
  deviceId?: string;
  /** Duplicates collapsed, ready to be written as one transaction. */
  changes: InboundChange[];
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; code?: string; status?: number };

/** DynamoDB rejects documents nested deeper than 32 levels. */
const MAX_DATA_DEPTH = 30;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function depthExceeds(value: unknown, limit: number): boolean {
  if (limit < 0) return true;
  if (Array.isArray(value)) return value.some((v) => depthExceeds(v, limit - 1));
  if (isPlainObject(value)) return Object.values(value).some((v) => depthExceeds(v, limit - 1));
  return false;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Validates a check-in body and collapses repeated entities.
 *
 * The collapse is not a nicety: a transaction may not touch the same key twice,
 * so an unfiltered client batch that edited one plant three times offline would
 * be rejected outright by DynamoDB. The last occurrence wins, which matches the
 * last-writer-wins policy the rest of the design uses.
 */
export function parseCheckinRequest(
  body: unknown,
  config: SyncConfig,
): ParseResult<CheckinRequest> {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }

  if (!isNonNegativeInteger(body.lastSyncedVersion)) {
    return { ok: false, error: 'lastSyncedVersion must be an integer >= 0' };
  }

  let deviceId: string | undefined;
  if (body.deviceId !== undefined) {
    if (typeof body.deviceId !== 'string' || body.deviceId.length > 128) {
      return { ok: false, error: 'deviceId must be a string of at most 128 characters' };
    }
    deviceId = body.deviceId;
  }

  const rawChanges = body.changes === undefined ? [] : body.changes;
  if (!Array.isArray(rawChanges)) {
    return { ok: false, error: 'changes must be an array' };
  }
  if (rawChanges.length > config.maxPushEntities) {
    return {
      ok: false,
      status: 413,
      code: 'PUSH_TOO_LARGE',
      error: `changes holds ${rawChanges.length} entities; at most ${config.maxPushEntities} per check-in — split the push and check in again`,
    };
  }

  const parsed: InboundChange[] = [];
  let totalBytes = 0;

  for (let i = 0; i < rawChanges.length; i++) {
    const raw = rawChanges[i];
    const at = `changes[${i}]`;

    if (!isPlainObject(raw)) {
      return { ok: false, error: `${at} must be an object` };
    }

    const typeError = validateEntityType(raw.type);
    if (typeError) return { ok: false, error: `${at}: ${typeError}` };

    const idError = validateEntityId(raw.id);
    if (idError) return { ok: false, error: `${at}: ${idError}` };

    if (raw.deleted !== undefined && typeof raw.deleted !== 'boolean') {
      return { ok: false, error: `${at}.deleted must be a boolean` };
    }
    const deleted = raw.deleted === true;

    if (raw.schemaVersion !== undefined && !isNonNegativeInteger(raw.schemaVersion)) {
      return { ok: false, error: `${at}.schemaVersion must be an integer >= 0` };
    }

    let data: Record<string, unknown> | undefined;
    if (raw.data !== undefined) {
      if (!isPlainObject(raw.data)) {
        return { ok: false, error: `${at}.data must be an object` };
      }
      if (depthExceeds(raw.data, MAX_DATA_DEPTH)) {
        return { ok: false, error: `${at}.data is nested deeper than ${MAX_DATA_DEPTH} levels` };
      }

      const bytes = Buffer.byteLength(JSON.stringify(raw.data));
      if (bytes > config.maxEntityBytes) {
        return {
          ok: false,
          status: 413,
          code: 'ENTITY_TOO_LARGE',
          error: `${at}.data is ${bytes} bytes; the limit is ${config.maxEntityBytes} — store photos as blobs instead`,
        };
      }
      totalBytes += bytes;
      data = raw.data;
    } else if (!deleted) {
      return { ok: false, error: `${at}.data is required unless deleted is true` };
    }

    parsed.push({
      type: raw.type as string,
      id: raw.id as string,
      ...(deleted ? { deleted: true } : {}),
      ...(raw.schemaVersion !== undefined ? { schemaVersion: raw.schemaVersion as number } : {}),
      ...(data !== undefined ? { data } : {}),
    });
  }

  if (totalBytes > config.maxPushBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PUSH_TOO_LARGE',
      error: `push is ${totalBytes} bytes; the limit is ${config.maxPushBytes} — split it across check-ins`,
    };
  }

  return {
    ok: true,
    value: { lastSyncedVersion: body.lastSyncedVersion, deviceId, changes: collapse(parsed) },
  };
}

/**
 * Keeps the latest change per (type, id) at the position where that entity
 * first appeared. Holding the original position keeps a batch's referential
 * order intact — an area created before the plant that points at it still
 * lands, and syncs, ahead of that plant.
 */
function collapse(changes: InboundChange[]): InboundChange[] {
  const lastByKey = new Map<string, InboundChange>();
  for (const change of changes) {
    lastByKey.set(`${change.type}#${change.id}`, change);
  }
  return [...lastByKey.values()];
}

export function parsePullQuery(
  query: Record<string, unknown>,
  config: SyncConfig,
): ParseResult<{ since: number; limit: number }> {
  let since = 0;
  if (query.since !== undefined && query.since !== '') {
    const parsed = Number(query.since);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return { ok: false, error: 'since must be an integer >= 0' };
    }
    since = parsed;
  }

  let limit = config.pullPageSize;
  if (query.limit !== undefined && query.limit !== '') {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, error: 'limit must be an integer >= 1' };
    }
    limit = Math.min(parsed, config.pullPageSize);
  }

  return { ok: true, value: { since, limit } };
}

export function parseBlobRequest(
  body: unknown,
  config: SyncConfig,
  allowedContentTypes: string[],
): ParseResult<{ contentType: string; contentLength: number }> {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }

  const { contentType, contentLength } = body;
  if (typeof contentType !== 'string' || !allowedContentTypes.includes(contentType)) {
    return {
      ok: false,
      error: `contentType is required and must be one of: ${allowedContentTypes.join(', ')}`,
    };
  }
  if (typeof contentLength !== 'number' || !Number.isInteger(contentLength) || contentLength < 1) {
    return { ok: false, error: 'contentLength must be a positive integer' };
  }
  if (contentLength > config.maxBlobBytes) {
    return {
      ok: false,
      status: 413,
      code: 'BLOB_TOO_LARGE',
      error: `contentLength ${contentLength} exceeds the ${config.maxBlobBytes} byte limit`,
    };
  }

  return { ok: true, value: { contentType, contentLength } };
}
