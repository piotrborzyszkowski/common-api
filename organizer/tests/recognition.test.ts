import request from 'supertest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

// Configure environment BEFORE importing app/config (config memoizes on load).
process.env.NODE_ENV = 'test';
process.env.DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
process.env.DYNAMODB_TAXONOMY_TABLE = 'organizer_taxonomy_test';
process.env.ORGANIZER_VISION_PROVIDER = 'mock';
process.env.ORGANIZER_APP_KEYS = 'test-app-key';
process.env.ORGANIZER_MIN_CERTAINTY = '0.35';
// Keep IP bucket generous so happy-path tests (all sharing 127.0.0.1) never trip it.
process.env.ORGANIZER_RATE_LIMIT_IP_MAX = '200';
process.env.ORGANIZER_RATE_LIMIT_IP_WINDOW_MS = '1000';

// eslint-disable-next-line @typescript-eslint/no-var-requires
import app from '../src/app';
import { TAXONOMY_TABLE } from '../src/config/dynamodb';
import { getCandidates, recordValue } from '../src/services/taxonomyService';
import { resetKeyCache } from '../src/services/appKeyStore';
import { resetRateLimit } from '../src/middleware/rateLimit';
import { resetConfig } from '../src/config';

const APP_KEY = 'test-app-key';

// 1x1 PNG — valid input sharp can decode.
const ONE_PX_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const localDynamo = new DynamoDBClient({
  region: 'us-east-1',
  endpoint: process.env.DYNAMODB_ENDPOINT,
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

async function createTaxonomyTable() {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: TAXONOMY_TABLE }));
  } catch {
    // table may not exist
  }

  await localDynamo.send(
    new CreateTableCommand({
      TableName: TAXONOMY_TABLE,
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
        { AttributeName: 'count', AttributeType: 'N' },
        { AttributeName: 'createdAt', AttributeType: 'S' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byCount',
          KeySchema: [
            { AttributeName: 'PK', KeyType: 'HASH' },
            { AttributeName: 'count', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'byRecency',
          KeySchema: [
            { AttributeName: 'PK', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
}

beforeAll(async () => {
  await createTaxonomyTable();
});

afterAll(async () => {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: TAXONOMY_TABLE }));
  } catch {
    // best-effort cleanup
  }
});

const DEVICE_ID = 'test-device-uuid-1';

beforeEach(() => {
  resetKeyCache();
  resetRateLimit();
  resetConfig();
});

describe('health', () => {
  it('GET /health works without auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('organizer-api');
  });
});

describe('app-level auth', () => {
  it('rejects requests without an app key', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: ONE_PX_PNG });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('unauthorized');
  });

  it('rejects requests with an invalid app key', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', 'wrong')
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: ONE_PX_PNG });
    expect(res.status).toBe(401);
  });

  it('accepts a valid app key via Authorization: AppKey', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('Authorization', `AppKey ${APP_KEY}`)
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: ONE_PX_PNG });
    expect(res.status).toBe(200);
  });
});

describe('POST /v1/recognition/recognize', () => {
  it('validates that image is present', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', DEVICE_ID)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });

  it('returns a structured recognition response with telemetry', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: ONE_PX_PNG });

    expect(res.status).toBe(200);
    expect(res.body.result).toBeDefined();
    expect(res.body.result.recognized).toBe(true);
    expect(res.body.result.suggestedName).toBe('Mock Object');
    expect(typeof res.body.result.category).toBe('string');
    expect(Array.isArray(res.body.result.tags)).toBe(true);
    expect(res.body.result.tags.length).toBeLessThanOrEqual(5);

    expect(res.body.telemetry).toBeDefined();
    expect(res.body.telemetry.provider).toBe('mock');
    expect(res.body.telemetry.model).toBeDefined();
    expect(typeof res.body.telemetry.latencyMs).toBe('number');
    expect(typeof res.body.telemetry.certainty).toBe('number');
    expect(res.body.telemetry).toHaveProperty('totalTokens');
    expect(res.body.telemetry).toHaveProperty('estimatedCostUsd');
  });

  it('persists category/tags so they become reusable candidates', async () => {
    await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: ONE_PX_PNG });

    // mock provider falls back to "miscellaneous" / "unsorted" on an empty taxonomy
    const cats = await getCandidates('category', 100, 10);
    const tags = await getCandidates('tag', 100, 10);
    expect(cats).toContain('miscellaneous');
    expect(tags.length).toBeGreaterThan(0);
  });

  it('returns 400 for undecodable image bytes', async () => {
    const garbage = Buffer.from('not an image at all').toString('base64');
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', DEVICE_ID)
      .send({ image: garbage });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });
});

describe('rate limiting', () => {
  it('rejects requests missing X-Device-Id with 400', async () => {
    const res = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .send({ image: ONE_PX_PNG });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });

  it('enforces per-device limit: 2nd request with same device ID returns 429', async () => {
    process.env.ORGANIZER_RATE_LIMIT_DEVICE_MAX = '1';
    process.env.ORGANIZER_RATE_LIMIT_DEVICE_WINDOW_MS = '1000';

    const first = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-a')
      .send({ image: ONE_PX_PNG });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-a')
      .send({ image: ONE_PX_PNG });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('rate_limited');
  });

  it('device buckets are isolated: different device IDs do not share quota', async () => {
    process.env.ORGANIZER_RATE_LIMIT_DEVICE_MAX = '1';
    process.env.ORGANIZER_RATE_LIMIT_DEVICE_WINDOW_MS = '1000';

    const resA = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-b')
      .send({ image: ONE_PX_PNG });
    expect(resA.status).toBe(200);

    const resB = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-c')
      .send({ image: ONE_PX_PNG });
    expect(resB.status).toBe(200);
  });

  it('enforces per-IP limit: request over the IP cap returns 429', async () => {
    process.env.ORGANIZER_RATE_LIMIT_IP_MAX = '1';
    process.env.ORGANIZER_RATE_LIMIT_IP_WINDOW_MS = '1000';

    const first = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-d')
      .send({ image: ONE_PX_PNG });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/v1/recognition/recognize')
      .set('X-App-Key', APP_KEY)
      .set('X-Device-Id', 'device-e')
      .send({ image: ONE_PX_PNG });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('rate_limited');
  });
});

describe('taxonomy candidates', () => {
  it('dedupes the union of common and recent', async () => {
    await recordValue('category', 'Tools');
    await recordValue('category', 'tools'); // same normalized key, bumps count
    await recordValue('category', 'Books');

    const cats = await getCandidates('category', 100, 10);
    const toolsCount = cats.filter((c) => c.toLowerCase() === 'tools').length;
    expect(toolsCount).toBe(1);
    expect(cats).toContain('Tools');
    expect(cats).toContain('Books');
  });
});
