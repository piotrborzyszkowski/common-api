// Must be first: sets the table names the DynamoDB config reads at import time.
import './helpers/syncTestEnv';

import request from 'supertest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import app from '../src/app';
import { dynamoDb, MAIN_TABLE, AI_PENDING_TABLE } from '../src/config/dynamodb';
import * as dynamo from '../src/services/dynamoService';
import { getSyncMeta, pruneTombstones, syncKeys } from '../src/services/syncService';

// Any `token-<sub>` authenticates as that user, so each test can have its own
// account and stay independent of the others.
jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: () => ({
      verify: async (token: string) => {
        const match = /^token-([\w-]+)$/.exec(token);
        if (!match) throw new Error('Invalid token');
        return { sub: match[1], email: `${match[1]}@test.com` };
      },
    }),
  },
}));

const localDynamo = new DynamoDBClient({
  region: 'us-east-1',
  endpoint: process.env.DYNAMODB_ENDPOINT,
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

async function createTable(tableName: string): Promise<void> {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: tableName }));
  } catch {
    // Table may not exist yet.
  }
  await localDynamo.send(
    new CreateTableCommand({
      TableName: tableName,
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
}

const checkin = (sub: string, body: object) =>
  request(app).post('/v2/sync/checkin').set('Authorization', `Bearer token-${sub}`).send(body);

const pull = (sub: string, query = '') =>
  request(app).get(`/v2/sync/changes${query}`).set('Authorization', `Bearer token-${sub}`);

const state = (sub: string) =>
  request(app).get('/v2/sync/state').set('Authorization', `Bearer token-${sub}`);

interface WireChange {
  type: string;
  id: string;
  version: number;
  deleted: boolean;
  data?: Record<string, unknown>;
  serverState?: Record<string, unknown>;
}

const byId = (changes: WireChange[], id: string): WireChange | undefined =>
  changes.find((c) => c.id === id);

beforeAll(async () => {
  await createTable(MAIN_TABLE);
  await createTable(AI_PENDING_TABLE);
});

afterAll(async () => {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: MAIN_TABLE }));
    await localDynamo.send(new DeleteTableCommand({ TableName: AI_PENDING_TABLE }));
  } catch {
    // Best effort.
  }
});

describe('check-in: the single-device happy path', () => {
  const user = 'u-proto';
  const gardenId = 'g-1';
  const areaId = 'a-1';
  const plantId = 'p-1';

  it('accepts a first push and stamps contiguous versions in the order sent', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 0,
      deviceId: 'phone',
      changes: [
        { type: 'garden', id: gardenId, data: { name: 'Home garden' }, schemaVersion: 3 },
        { type: 'area', id: areaId, data: { name: 'Raised bed', gardenId } },
        { type: 'plant', id: plantId, data: { nickname: 'Basil', areaId } },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.pushApplied).toBe(true);
    expect(res.body.head).toBe(3);
    expect(res.body.changes).toEqual([]);
    expect(res.body.applied).toEqual([
      { type: 'garden', id: gardenId, version: 1 },
      { type: 'area', id: areaId, version: 2 },
      { type: 'plant', id: plantId, version: 3 },
    ]);
  });

  it('returns the whole feed to a fresh device, oldest first', async () => {
    const res = await pull(user, '?since=0');

    expect(res.status).toBe(200);
    expect(res.body.head).toBe(3);
    expect(res.body.nextSince).toBeUndefined();
    expect(res.body.changes.map((c: WireChange) => c.version)).toEqual([1, 2, 3]);

    const garden = byId(res.body.changes, gardenId);
    expect(garden).toMatchObject({ type: 'garden', deleted: false, schemaVersion: 3 });
    expect(garden?.data).toMatchObject({ name: 'Home garden' });
  });

  it('tells a second device it is behind and hands it the changes, without applying its push', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 0,
      deviceId: 'tablet',
      changes: [{ type: 'plant', id: 'p-from-tablet', data: { nickname: 'Should not land' } }],
    });

    expect(res.status).toBe(200);
    expect(res.body.pushApplied).toBe(false);
    expect(res.body.reason).toBe('behind');
    expect(res.body.applied).toEqual([]);
    expect(res.body.changes).toHaveLength(3);
    // The refused entity must not exist — the client re-stamps and pushes again.
    expect(byId(res.body.changes, 'p-from-tablet')).toBeUndefined();
    expect((await getSyncMeta(user))?.head).toBe(3);
  });

  it('is a no-op when the client is already at head', async () => {
    const res = await checkin(user, { lastSyncedVersion: 3, changes: [] });

    expect(res.status).toBe(200);
    expect(res.body.pushApplied).toBe(true);
    expect(res.body.head).toBe(3);
    expect(res.body.changes).toEqual([]);
  });

  it('compacts the feed: an edited entity appears once, at its latest version', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 3,
      changes: [{ type: 'garden', id: gardenId, data: { name: 'Home garden (renamed)' } }],
    });
    expect(res.body.head).toBe(4);

    const full = await pull(user, '?since=0');
    expect(full.body.changes).toHaveLength(3);
    expect(byId(full.body.changes, gardenId)).toMatchObject({ version: 4 });
    expect(byId(full.body.changes, gardenId)?.data).toMatchObject({
      name: 'Home garden (renamed)',
    });

    const delta = await pull(user, '?since=3');
    expect(delta.body.changes).toHaveLength(1);
    expect(delta.body.changes[0].id).toBe(gardenId);
  });

  it('collapses an entity edited several times in one push', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 4,
      changes: [
        { type: 'area', id: areaId, data: { name: 'first' } },
        { type: 'area', id: areaId, data: { name: 'second' } },
        { type: 'area', id: areaId, data: { name: 'final' } },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.applied).toEqual([{ type: 'area', id: areaId, version: 5 }]);
    expect(res.body.head).toBe(5);

    const delta = await pull(user, '?since=4');
    expect(delta.body.changes[0].data).toMatchObject({ name: 'final' });
  });

  it('round-trips a type the server has never heard of', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 5,
      changes: [
        { type: 'watering-log', id: 'w-1', data: { litres: 2.5, nested: { note: 'evening' } } },
      ],
    });
    expect(res.body.pushApplied).toBe(true);

    const delta = await pull(user, '?since=5');
    expect(delta.body.changes[0]).toMatchObject({ type: 'watering-log', id: 'w-1' });
    expect(delta.body.changes[0].data).toEqual({ litres: 2.5, nested: { note: 'evening' } });
  });

  it('soft-deletes: the tombstone syncs and the entity leaves the CRUD endpoints', async () => {
    const before = await request(app)
      .get('/v2/plants')
      .set('Authorization', `Bearer token-${user}`);
    expect(before.body.some((p: { plantId: string }) => p.plantId === plantId)).toBe(true);

    const res = await checkin(user, {
      lastSyncedVersion: 6,
      changes: [{ type: 'plant', id: plantId, deleted: true }],
    });
    expect(res.body.pushApplied).toBe(true);
    expect(res.body.head).toBe(7);

    const delta = await pull(user, '?since=6');
    expect(delta.body.changes[0]).toMatchObject({ type: 'plant', id: plantId, deleted: true });
    expect(delta.body.changes[0].data).toBeUndefined();

    const after = await request(app)
      .get('/v2/plants')
      .set('Authorization', `Bearer token-${user}`);
    expect(after.body.some((p: { plantId: string }) => p.plantId === plantId)).toBe(false);
  });

  it('restores a tombstoned entity when the client pushes it live again', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 7,
      changes: [{ type: 'plant', id: plantId, data: { nickname: 'Basil (back)', areaId } }],
    });
    expect(res.body.pushApplied).toBe(true);

    const delta = await pull(user, '?since=7');
    expect(delta.body.changes[0]).toMatchObject({ deleted: false });
    expect(delta.body.changes[0].data).toMatchObject({ nickname: 'Basil (back)' });

    const plants = await request(app)
      .get('/v2/plants')
      .set('Authorization', `Bearer token-${user}`);
    expect(plants.body.some((p: { plantId: string }) => p.plantId === plantId)).toBe(true);
  });

  it('refuses a watermark from the future and asks the client to re-seed', async () => {
    const res = await checkin(user, { lastSyncedVersion: 999, changes: [] });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('RESEED_REQUIRED');
    expect(res.body.head).toBe(8);
  });

  it('reports head and limits for diagnostics', async () => {
    const res = await state(user);
    expect(res.status).toBe(200);
    expect(res.body.head).toBe(8);
    expect(res.body.limits.maxPushEntities).toBeGreaterThan(0);
  });
});

describe('check-in: two devices racing', () => {
  const user = 'u-race';

  beforeAll(async () => {
    await checkin(user, {
      lastSyncedVersion: 0,
      changes: [{ type: 'garden', id: 'g', data: { name: 'seed' } }],
    });
  });

  it('lets exactly one of two simultaneous pushes claim the versions, and loses no edit', async () => {
    const head = (await getSyncMeta(user))!.head;

    const [phone, tablet] = await Promise.all([
      checkin(user, {
        lastSyncedVersion: head,
        deviceId: 'phone',
        changes: [{ type: 'plant', id: 'from-phone', data: { nickname: 'phone' } }],
      }),
      checkin(user, {
        lastSyncedVersion: head,
        deviceId: 'tablet',
        changes: [{ type: 'plant', id: 'from-tablet', data: { nickname: 'tablet' } }],
      }),
    ]);

    const winner = [phone, tablet].filter((r) => r.body.pushApplied === true);
    const loser = [phone, tablet].filter((r) => r.body.pushApplied === false);
    expect(winner).toHaveLength(1);
    expect(loser).toHaveLength(1);

    // The loser is handed the winner's change so it can merge and re-push.
    expect(loser[0].body.reason).toBe('behind');
    expect(loser[0].body.changes.length).toBeGreaterThanOrEqual(1);
    expect((await getSyncMeta(user))!.head).toBe(head + 1);

    // The refused edit is still pending on that device. This is the client's
    // retry: pull, then re-stamp the same entity above the new head.
    const losingId = loser[0] === phone ? 'from-phone' : 'from-tablet';
    const retry = await checkin(user, {
      lastSyncedVersion: loser[0].body.head,
      deviceId: 'loser-retry',
      changes: [{ type: 'plant', id: losingId, data: { nickname: 'retried' } }],
    });
    expect(retry.body.pushApplied).toBe(true);

    // Both devices' edits survived the race.
    const all = await pull(user, '?since=0');
    const ids = all.body.changes.map((c: WireChange) => c.id);
    expect(ids).toContain('from-phone');
    expect(ids).toContain('from-tablet');
  });
});

describe('server-owned state', () => {
  const user = 'u-ai';

  it('survives a client push and reaches devices as read-only serverState', async () => {
    await checkin(user, {
      lastSyncedVersion: 0,
      changes: [{ type: 'plant', id: 'p-ai', data: { nickname: 'Monstera' } }],
    });

    // The AI flow writes analysis onto the plant.
    await dynamo.applyAiResultToPlant(user, 'p-ai', {
      recognitionStatus: 'identified',
      condition: { status: 'healthy', summary: 'Looking good' },
    });

    const afterAi = await pull(user, '?since=1');
    expect(afterAi.body.changes[0].serverState?.state).toMatchObject({ condition: 'healthy' });
    const versionAfterAi = afterAi.body.changes[0].version;
    expect(versionAfterAi).toBe(2);

    // The client pushes the plant again, unaware of the analysis. An entity
    // write must not erase server-owned attributes.
    const res = await checkin(user, {
      lastSyncedVersion: 2,
      changes: [{ type: 'plant', id: 'p-ai', data: { nickname: 'Monstera deliciosa' } }],
    });
    expect(res.body.pushApplied).toBe(true);

    const afterPush = await pull(user, '?since=2');
    expect(afterPush.body.changes[0].data).toMatchObject({ nickname: 'Monstera deliciosa' });
    expect(afterPush.body.changes[0].serverState?.state).toMatchObject({ condition: 'healthy' });
  });
});

describe('pagination', () => {
  const user = 'u-page';

  beforeAll(() => {
    process.env.SYNC_PULL_PAGE_SIZE = '2';
  });

  afterAll(() => {
    delete process.env.SYNC_PULL_PAGE_SIZE;
  });

  it('walks the feed with the version cursor and never repeats or skips', async () => {
    await checkin(user, {
      lastSyncedVersion: 0,
      changes: Array.from({ length: 5 }, (_, i) => ({
        type: 'plant',
        id: `p-${i}`,
        data: { nickname: `plant ${i}` },
      })),
    });

    const seen: number[] = [];
    let since = 0;
    for (let page = 0; page < 10; page++) {
      const res = await pull(user, `?since=${since}`);
      expect(res.body.changes.length).toBeLessThanOrEqual(2);
      seen.push(...res.body.changes.map((c: WireChange) => c.version));
      if (res.body.nextSince === undefined) break;
      since = res.body.nextSince;
    }

    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('data written before sync existed', () => {
  const user = 'u-legacy';
  let areaId: string;

  it('is adopted into the feed on first contact', async () => {
    const area = await request(app)
      .post('/v2/areas')
      .set('Authorization', `Bearer token-${user}`)
      .send({ name: 'Old backyard', soilType: 'loamy' });
    expect(area.status).toBe(201);
    areaId = area.body.areaId;

    const plant = await request(app)
      .post('/v2/plants')
      .set('Authorization', `Bearer token-${user}`)
      .send({ nickname: 'Old fern' });
    expect(plant.status).toBe(201);

    // Written through the CRUD routes with no sync meta — unversioned so far.
    const raw = await dynamoDb.send(
      new GetCommand({ TableName: MAIN_TABLE, Key: { PK: `USER#${user}`, SK: `AREA#${areaId}` } }),
    );
    expect(raw.Item?.version).toBeUndefined();

    const res = await pull(user, '?since=0');
    expect(res.body.head).toBe(2);
    expect(res.body.changes).toHaveLength(2);

    const adoptedArea = byId(res.body.changes, areaId);
    expect(adoptedArea?.type).toBe('area');
    expect(adoptedArea?.data).toMatchObject({ name: 'Old backyard', soilType: 'loamy' });
  });

  it('keeps CRUD writes in the feed once sync is on', async () => {
    const patched = await request(app)
      .patch(`/v2/areas/${areaId}`)
      .set('Authorization', `Bearer token-${user}`)
      .send({ name: 'Renamed by REST' });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('Renamed by REST');

    const res = await pull(user, '?since=2');
    expect(res.body.head).toBe(3);
    expect(res.body.changes).toHaveLength(1);
    expect(res.body.changes[0].data).toMatchObject({ name: 'Renamed by REST' });
  });

  it('makes synced entities visible to the CRUD endpoints', async () => {
    await checkin(user, {
      lastSyncedVersion: 3,
      changes: [{ type: 'area', id: 'a-from-sync', data: { name: 'Pushed bed', soilType: 'sandy' } }],
    });

    const areas = await request(app)
      .get('/v2/areas')
      .set('Authorization', `Bearer token-${user}`);
    const pushed = areas.body.find((a: { areaId: string }) => a.areaId === 'a-from-sync');
    expect(pushed).toMatchObject({ name: 'Pushed bed', soilType: 'sandy', isArchived: false });
  });

  it('versions an archive through the CRUD route', async () => {
    const before = (await getSyncMeta(user))!.head;
    await request(app)
      .post(`/v2/areas/${areaId}/archive`)
      .set('Authorization', `Bearer token-${user}`);

    const res = await pull(user, `?since=${before}`);
    expect(res.body.changes).toHaveLength(1);
    expect(res.body.changes[0].data).toMatchObject({ isArchived: true });
  });
});

describe('isolation between users', () => {
  it('never leaks one account feed into another', async () => {
    await checkin('u-alice', {
      lastSyncedVersion: 0,
      changes: [{ type: 'garden', id: 'alice-garden', data: { name: 'Alice' } }],
    });

    const bob = await pull('u-bob', '?since=0');
    expect(bob.status).toBe(200);
    expect(bob.body.head).toBe(0);
    expect(bob.body.changes).toEqual([]);
  });
});

describe('tombstone pruning', () => {
  const user = 'u-prune';

  it('drops expired tombstones and forces stale clients to re-seed', async () => {
    await checkin(user, {
      lastSyncedVersion: 0,
      changes: [
        { type: 'plant', id: 'keep', data: { nickname: 'keep' } },
        { type: 'plant', id: 'goner', data: { nickname: 'goner' } },
      ],
    });
    await checkin(user, {
      lastSyncedVersion: 2,
      changes: [{ type: 'plant', id: 'goner', deleted: true }],
    });

    const pruned = await pruneTombstones(user, 0, new Date(Date.now() + 1000));
    expect(pruned).toEqual({ pruned: 1, oldestRetainedVersion: 3 });

    const gone = await dynamoDb.send(
      new GetCommand({ TableName: MAIN_TABLE, Key: syncKeys.entity(user, 'plant', 'goner') }),
    );
    expect(gone.Item).toBeUndefined();

    // A client that never saw the delete cannot be told about it any more.
    const stale = await pull(user, '?since=2');
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('RESEED_REQUIRED');

    // A full re-seed still works, and no longer mentions the deleted plant.
    const reseed = await pull(user, '?since=0');
    expect(reseed.status).toBe(200);
    expect(reseed.body.changes.map((c: WireChange) => c.id)).toEqual(['keep']);
  });
});

describe('request validation', () => {
  const user = 'u-invalid';

  it('rejects a type that would target server-owned items', async () => {
    const res = await checkin(user, {
      lastSyncedVersion: 0,
      changes: [{ type: 'quota', id: 'AI_V2#20260101', data: { used: 0 } }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/reserved/);
  });

  it('rejects a missing payload, a bad id and a bad watermark', async () => {
    expect((await checkin(user, { lastSyncedVersion: 0, changes: [{ type: 'plant', id: 'p' }] })).status).toBe(400);
    expect(
      (await checkin(user, { lastSyncedVersion: 0, changes: [{ type: 'plant', id: 'a b', data: {} }] })).status,
    ).toBe(400);
    expect((await checkin(user, { lastSyncedVersion: -1 })).status).toBe(400);
    expect((await pull(user, '?since=abc')).status).toBe(400);
  });

  it('rejects a push larger than one transaction', async () => {
    process.env.SYNC_MAX_PUSH_ENTITIES = '2';
    try {
      const res = await checkin(user, {
        lastSyncedVersion: 0,
        changes: Array.from({ length: 3 }, (_, i) => ({
          type: 'plant',
          id: `p${i}`,
          data: { nickname: 'x' },
        })),
      });
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('PUSH_TOO_LARGE');
    } finally {
      delete process.env.SYNC_MAX_PUSH_ENTITIES;
    }
  });

  it('requires authentication', async () => {
    expect((await request(app).post('/v2/sync/checkin').send({ lastSyncedVersion: 0 })).status).toBe(401);
    expect((await request(app).get('/v2/sync/changes')).status).toBe(401);
  });
});

describe('entitlement gate', () => {
  it('blocks sync for users without the product once enforcement is on', async () => {
    process.env.ENFORCE_ENTITLEMENTS = 'true';
    try {
      const res = await checkin('u-unpaid', { lastSyncedVersion: 0, changes: [] });
      expect(res.status).toBe(403);
      expect(res.body.required).toBe('plants-backup');
    } finally {
      delete process.env.ENFORCE_ENTITLEMENTS;
    }
  });
});

describe('blob endpoints without a bucket configured', () => {
  const user = 'u-blob';

  it('reports the feature as unavailable rather than failing opaquely', async () => {
    const upload = await request(app)
      .post('/v2/sync/blobs')
      .set('Authorization', `Bearer token-${user}`)
      .send({ contentType: 'image/jpeg', contentLength: 1024 });
    expect(upload.status).toBe(503);
    expect(upload.body.code).toBe('BLOB_STORAGE_DISABLED');

    const download = await request(app)
      .get('/v2/sync/blobs/7c9e6679-7425-40de-944b-e07fc1f90ae7')
      .set('Authorization', `Bearer token-${user}`);
    expect(download.status).toBe(503);
  });

  it('rejects a blob id it never issued', async () => {
    const res = await request(app)
      .get('/v2/sync/blobs/not-a-uuid')
      .set('Authorization', `Bearer token-${user}`);
    expect(res.status).toBe(400);
  });
});
