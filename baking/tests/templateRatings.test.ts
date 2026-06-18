import request from 'supertest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

// Configure environment BEFORE importing app/config (config memoizes on load).
process.env.NODE_ENV = 'test';
process.env.DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
process.env.DYNAMODB_RATINGS_TABLE = 'baking_template_ratings_test';
process.env.BAKING_APP_KEYS = 'test-app-key';

import app from '../src/app';
import { RATINGS_TABLE } from '../src/config/dynamodb';
import { listRatings } from '../src/services/ratingService';
import { resetKeyCache } from '../src/services/appKeyStore';
import { resetConfig } from '../src/config';

const APP_KEY = 'test-app-key';

const localDynamo = new DynamoDBClient({
  region: 'us-east-1',
  endpoint: process.env.DYNAMODB_ENDPOINT,
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

async function createRatingsTable() {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: RATINGS_TABLE }));
  } catch {
    // table may not exist
  }

  await localDynamo.send(
    new CreateTableCommand({
      TableName: RATINGS_TABLE,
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

beforeAll(async () => {
  await createRatingsTable();
});

afterAll(async () => {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: RATINGS_TABLE }));
  } catch {
    // best-effort cleanup
  }
});

beforeEach(() => {
  resetKeyCache();
  resetConfig();
});

const ENDPOINT = '/v1/template-ratings';

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    templateId: 'sourdough-country-loaf',
    version: 1,
    rating: 4,
    comment: 'Lovely open crumb',
    ...overrides,
  };
}

describe('health', () => {
  it('GET /health works without auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('baking-api');
  });
});

describe('app-level auth', () => {
  it('rejects requests without an app key', async () => {
    const res = await request(app).post(ENDPOINT).send(validBody());
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('unauthorized');
  });

  it('rejects requests with an invalid app key', async () => {
    const res = await request(app).post(ENDPOINT).set('X-App-Key', 'wrong').send(validBody());
    expect(res.status).toBe(401);
  });

  it('accepts a valid app key via Authorization: AppKey', async () => {
    const res = await request(app)
      .post(ENDPOINT)
      .set('Authorization', `AppKey ${APP_KEY}`)
      .send(validBody());
    expect(res.status).toBe(201);
  });
});

describe('POST /v1/template-ratings — success', () => {
  it('records a rating and echoes the template version back', async () => {
    const res = await request(app).post(ENDPOINT).set('X-App-Key', APP_KEY).send(validBody());

    expect(res.status).toBe(201);
    expect(res.body.templateId).toBe('sourdough-country-loaf');
    expect(res.body.version).toBe(1);
    expect(res.body.rating).toBe(4);
    expect(res.body.comment).toBe('Lovely open crumb');
    expect(typeof res.body.ratingId).toBe('string');
    expect(typeof res.body.createdAt).toBe('string');
    expect(typeof res.body.updatedAt).toBe('string');
  });

  it('allows comment to be omitted and returns it as null', async () => {
    const res = await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ comment: undefined }));

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('comment', null);
  });

  it('persists a rating that can be queried by template id and version', async () => {
    await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ templateId: 'rye-100', version: 2, rating: 5, bakeId: 'bake-xyz' }));

    const stored = await listRatings('rye-100', 2);
    expect(stored).toHaveLength(1);
    expect(stored[0].rating).toBe(5);
    expect(stored[0].ratingId).toBe('bake-xyz');
  });

  it('upserts (overwrites) when the same bakeId is submitted again', async () => {
    await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ templateId: 'baguette', version: 1, rating: 2, bakeId: 'bake-dupe' }));

    const second = await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ templateId: 'baguette', version: 1, rating: 5, bakeId: 'bake-dupe' }));

    expect(second.status).toBe(201);

    const stored = await listRatings('baguette', 1);
    expect(stored).toHaveLength(1);
    expect(stored[0].rating).toBe(5);
    // createdAt preserved across the overwrite
    expect(new Date(stored[0].updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(stored[0].createdAt).getTime(),
    );
  });

  it('creates separate records for anonymous (no bakeId) submissions', async () => {
    await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ templateId: 'focaccia', version: 1, rating: 3 }));
    await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody({ templateId: 'focaccia', version: 1, rating: 4 }));

    const stored = await listRatings('focaccia', 1);
    expect(stored.length).toBe(2);
  });
});

describe('POST /v1/template-ratings — validation', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['missing templateId', { templateId: undefined }],
    ['templateId with whitespace', { templateId: 'has space' }],
    ['templateId with leading/trailing whitespace', { templateId: '  padded  ' }],
    ['templateId too long', { templateId: 'x'.repeat(101) }],
    ['missing version', { version: undefined }],
    ['version below 1', { version: 0 }],
    ['non-integer version', { version: 1.5 }],
    ['missing rating', { rating: undefined }],
    ['rating below 1', { rating: 0 }],
    ['rating above 5', { rating: 6 }],
    ['non-integer rating', { rating: 3.5 }],
    ['non-string comment', { comment: 123 }],
    ['empty string comment', { comment: '' }],
  ];

  it.each(cases)('rejects %s with 400', async (_label, override) => {
    const res = await request(app)
      .post(ENDPOINT)
      .set('X-App-Key', APP_KEY)
      .send(validBody(override));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });
});
