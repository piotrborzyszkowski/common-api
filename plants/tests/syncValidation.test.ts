/**
 * Pure rules behind /v2/sync: request validation, duplicate collapsing,
 * projections. No DynamoDB, no network.
 */
import { loadSyncConfig } from '../src/config/sync';
import {
  parseBlobRequest,
  parseCheckinRequest,
  parsePullQuery,
} from '../src/services/syncValidation';
import {
  dataFromLegacyItem,
  projectionFor,
  serverStateFor,
  typeToSkPrefix,
  validateEntityId,
  validateEntityType,
} from '../src/services/syncTypes';
import {
  ALLOWED_BLOB_CONTENT_TYPES,
  createUploadSlot,
  isValidBlobId,
  resetBlobClient,
} from '../src/services/blobService';

const config = loadSyncConfig();

function change(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'plant', id: 'p1', data: { nickname: 'Fern' }, ...overrides };
}

describe('entity type and id rules', () => {
  it('accepts the known types and new client-only types', () => {
    for (const type of ['garden', 'area', 'plant', 'raised-bed']) {
      expect(validateEntityType(type)).toBeNull();
    }
  });

  it('rejects types that would collide with server-owned items', () => {
    // A client that could write QUOTA#... would be editing its own AI quota.
    for (const type of ['quota', 'profile', 'subscription', 'pending-ai', 'sync', 'catalog']) {
      expect(validateEntityType(type)).toMatch(/reserved/);
    }
  });

  it('rejects malformed types', () => {
    for (const type of ['Plant', '1plant', 'plant_x', 'plant#x', '', 'a'.repeat(33), 42]) {
      expect(validateEntityType(type)).not.toBeNull();
    }
  });

  it('maps types to sort-key prefixes', () => {
    expect(typeToSkPrefix('garden')).toBe('GARDEN');
    expect(typeToSkPrefix('raised-bed')).toBe('RAISED_BED');
  });

  it('rejects ids that could reshape the sort key', () => {
    expect(validateEntityId('7c9e6679-7425-40de-944b-e07fc1f90ae7')).toBeNull();
    for (const id of ['', 'a#b', 'a b', 'a'.repeat(129), null]) {
      expect(validateEntityId(id)).not.toBeNull();
    }
  });
});

describe('parseCheckinRequest', () => {
  it('accepts a minimal check-in with no changes', () => {
    const result = parseCheckinRequest({ lastSyncedVersion: 0 }, config);
    expect(result).toEqual({ ok: true, value: { lastSyncedVersion: 0, deviceId: undefined, changes: [] } });
  });

  it('requires an integer lastSyncedVersion', () => {
    for (const value of [undefined, -1, 1.5, '3', null]) {
      const result = parseCheckinRequest({ lastSyncedVersion: value }, config);
      expect(result.ok).toBe(false);
    }
  });

  it('rejects a non-object body', () => {
    expect(parseCheckinRequest('nope', config).ok).toBe(false);
    expect(parseCheckinRequest([], config).ok).toBe(false);
  });

  it('requires data unless the change is a delete', () => {
    const withoutData = parseCheckinRequest(
      { lastSyncedVersion: 0, changes: [{ type: 'plant', id: 'p1' }] },
      config,
    );
    expect(withoutData.ok).toBe(false);

    const tombstone = parseCheckinRequest(
      { lastSyncedVersion: 0, changes: [{ type: 'plant', id: 'p1', deleted: true }] },
      config,
    );
    expect(tombstone.ok).toBe(true);
  });

  it('rejects data that is not an object', () => {
    for (const data of ['x', 42, [], null]) {
      expect(parseCheckinRequest({ lastSyncedVersion: 0, changes: [change({ data })] }, config).ok).toBe(
        false,
      );
    }
  });

  it('rejects documents nested deeper than DynamoDB allows', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { nested: deep };

    const result = parseCheckinRequest({ lastSyncedVersion: 0, changes: [change({ data: deep })] }, config);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/nested deeper/);
  });

  it('collapses repeated entities to their latest value, keeping first position', () => {
    // A transaction may not touch one key twice, so an offline batch that edited
    // the same plant three times has to be reduced before it is written. The
    // plant keeps slot 0 so a batch's referential order survives collapsing.
    const result = parseCheckinRequest(
      {
        lastSyncedVersion: 4,
        changes: [
          change({ data: { nickname: 'first' } }),
          { type: 'area', id: 'a1', data: { name: 'Bed' } },
          change({ data: { nickname: 'last' } }),
        ],
      },
      config,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.changes).toEqual([
      { type: 'plant', id: 'p1', data: { nickname: 'last' } },
      { type: 'area', id: 'a1', data: { name: 'Bed' } },
    ]);
  });

  it('treats the same id under different types as different entities', () => {
    const result = parseCheckinRequest(
      {
        lastSyncedVersion: 0,
        changes: [
          { type: 'plant', id: 'same', data: {} },
          { type: 'area', id: 'same', data: {} },
        ],
      },
      config,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.changes).toHaveLength(2);
  });

  it('rejects a push with more entities than one transaction can hold', () => {
    const changes = Array.from({ length: config.maxPushEntities + 1 }, (_, i) =>
      change({ id: `p${i}` }),
    );
    const result = parseCheckinRequest({ lastSyncedVersion: 0, changes }, config);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
      expect(result.code).toBe('PUSH_TOO_LARGE');
    }
  });

  it('rejects an oversized entity payload', () => {
    const small = { ...config, maxEntityBytes: 256 };
    const result = parseCheckinRequest(
      { lastSyncedVersion: 0, changes: [change({ data: { notes: 'x'.repeat(500) } })] },
      small,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
      expect(result.code).toBe('ENTITY_TOO_LARGE');
      expect(result.error).toMatch(/blobs/);
    }
  });

  it('rejects a push whose total payload exceeds the transaction budget', () => {
    const tight = { ...config, maxPushBytes: 400 };
    const changes = Array.from({ length: 5 }, (_, i) =>
      change({ id: `p${i}`, data: { notes: 'x'.repeat(100) } }),
    );

    const result = parseCheckinRequest({ lastSyncedVersion: 0, changes }, tight);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PUSH_TOO_LARGE');
  });

  it('validates deviceId and schemaVersion', () => {
    expect(parseCheckinRequest({ lastSyncedVersion: 0, deviceId: 5 }, config).ok).toBe(false);
    expect(parseCheckinRequest({ lastSyncedVersion: 0, deviceId: 'a'.repeat(129) }, config).ok).toBe(false);
    expect(
      parseCheckinRequest({ lastSyncedVersion: 0, changes: [change({ schemaVersion: -1 })] }, config).ok,
    ).toBe(false);
    expect(
      parseCheckinRequest({ lastSyncedVersion: 0, changes: [change({ deleted: 'yes' })] }, config).ok,
    ).toBe(false);
  });
});

describe('parsePullQuery', () => {
  it('defaults since to 0 and limit to the page size', () => {
    const result = parsePullQuery({}, config);
    expect(result).toEqual({ ok: true, value: { since: 0, limit: config.pullPageSize } });
  });

  it('caps limit at the configured page size', () => {
    const result = parsePullQuery({ limit: String(config.pullPageSize + 50) }, config);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.limit).toBe(config.pullPageSize);
  });

  it('rejects nonsense', () => {
    expect(parsePullQuery({ since: '-1' }, config).ok).toBe(false);
    expect(parsePullQuery({ since: 'abc' }, config).ok).toBe(false);
    expect(parsePullQuery({ limit: '0' }, config).ok).toBe(false);
  });
});

describe('projections', () => {
  it('mirrors envelope fields the pre-sync endpoints read', () => {
    const projection = projectionFor('area', 'a1', 'u1', { name: 'Bed', phMin: 6 }, false);
    expect(projection).toMatchObject({ areaId: 'a1', userId: 'u1', name: 'Bed', phMin: 6 });
  });

  it('reports cleared fields as undefined so the caller removes them', () => {
    const projection = projectionFor('area', 'a1', 'u1', { name: 'Bed' }, false);
    expect(projection.description).toBeUndefined();
    expect('description' in projection).toBe(true);
  });

  it('defaults isArchived so synced entities appear in the list endpoints', () => {
    expect(projectionFor('plant', 'p1', 'u1', { nickname: 'Fern' }, false).isArchived).toBe(false);
  });

  it('archives a tombstone so the pre-sync list endpoints stop serving it', () => {
    expect(projectionFor('plant', 'p1', 'u1', undefined, true).isArchived).toBe(true);
  });

  it('leaves unknown types envelope-only', () => {
    expect(projectionFor('raised-bed', 'r1', 'u1', { name: 'x' }, false)).toEqual({});
  });

  it('rebuilds an envelope from an item written before sync existed', () => {
    const data = dataFromLegacyItem('area', {
      PK: 'USER#u1',
      SK: 'AREA#a1',
      name: 'Backyard',
      soilType: 'loamy',
      createdAt: '2026-01-01T00:00:00.000Z',
      internal: 'ignored',
    });
    expect(data).toEqual({
      name: 'Backyard',
      soilType: 'loamy',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('exposes AI analysis as read-only server state', () => {
    expect(serverStateFor('plant', { state: { condition: 'healthy' } })).toEqual({
      state: { condition: 'healthy' },
    });
    expect(serverStateFor('plant', {})).toBeUndefined();
    expect(serverStateFor('area', { state: { x: 1 } })).toBeUndefined();
  });
});

describe('blob requests', () => {
  it('requires an allowed content type and a positive length', () => {
    expect(parseBlobRequest({}, config, ALLOWED_BLOB_CONTENT_TYPES).ok).toBe(false);
    expect(
      parseBlobRequest({ contentType: 'application/pdf', contentLength: 10 }, config, ALLOWED_BLOB_CONTENT_TYPES).ok,
    ).toBe(false);
    expect(
      parseBlobRequest({ contentType: 'image/jpeg', contentLength: 0 }, config, ALLOWED_BLOB_CONTENT_TYPES).ok,
    ).toBe(false);
    expect(
      parseBlobRequest({ contentType: 'image/jpeg', contentLength: 1024 }, config, ALLOWED_BLOB_CONTENT_TYPES),
    ).toEqual({ ok: true, value: { contentType: 'image/jpeg', contentLength: 1024 } });
  });

  it('rejects a blob over the size cap', () => {
    const result = parseBlobRequest(
      { contentType: 'image/jpeg', contentLength: config.maxBlobBytes + 1 },
      config,
      ALLOWED_BLOB_CONTENT_TYPES,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BLOB_TOO_LARGE');
  });

  it('only accepts blob ids it issued', () => {
    expect(isValidBlobId('7c9e6679-7425-40de-944b-e07fc1f90ae7')).toBe(true);
    // Path traversal to another user's prefix must never validate.
    expect(isValidBlobId('../../users/other/blobs/x')).toBe(false);
    expect(isValidBlobId('7c9e6679')).toBe(false);
  });
});

describe('presigned uploads', () => {
  const saved = { ...process.env };

  beforeAll(() => {
    process.env.SYNC_BLOB_BUCKET = 'plantera-blobs-test';
    process.env.AWS_REGION = 'us-east-1';
    process.env.AWS_ACCESS_KEY_ID = 'AKIATESTTESTTESTTEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-for-signing-only';
    delete process.env.AWS_PROFILE;
    resetBlobClient();
  });

  afterAll(() => {
    process.env = { ...saved };
    resetBlobClient();
  });

  it('signs a URL scoped to the caller own prefix', async () => {
    // Signing is local arithmetic — no S3 call is made here.
    const slot = await createUploadSlot('user-001', 'image/jpeg', 2048);

    expect(slot.blobId).toMatch(/^[0-9a-f-]{36}$/);
    expect(slot.url).toContain('/users/user-001/blobs/');
    expect(slot.url).toContain('X-Amz-Signature=');
    expect(slot.requiredHeaders['Content-Length']).toBe('2048');
    expect(new Date(slot.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('issues a distinct blob id per slot, so two devices cannot collide', async () => {
    const [a, b] = await Promise.all([
      createUploadSlot('user-001', 'image/jpeg', 10),
      createUploadSlot('user-001', 'image/jpeg', 10),
    ]);
    expect(a.blobId).not.toBe(b.blobId);
  });
});
