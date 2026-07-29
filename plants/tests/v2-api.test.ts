import request from 'supertest';
import app from '../src/app';
import { dynamoDb, MAIN_TABLE, AI_PENDING_TABLE } from '../src/config/dynamodb';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { speciesSeedData } from '../src/seeds/speciesData';
import { v4 as uuidv4 } from 'uuid';

// Mock the Cognito JWT verifier
jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: () => ({
      verify: async (token: string) => {
        if (token === 'valid-token-user-1') {
          return { sub: 'user-001', email: 'user1@test.com' };
        }
        if (token === 'valid-token-user-2') {
          return { sub: 'user-002', email: 'user2@test.com' };
        }
        throw new Error('Invalid token');
      },
    }),
  },
}));

const USER_1_TOKEN = 'valid-token-user-1';
const USER_2_TOKEN = 'valid-token-user-2';

// Helper to set up DynamoDB local tables
const localDynamo = new DynamoDBClient({
  region: 'us-east-1',
  endpoint: process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

async function createTestTable(tableName: string, hasTtl = false) {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: tableName }));
  } catch {
    // Table may not exist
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

async function seedSpecies() {
  for (const data of speciesSeedData) {
    const speciesId = uuidv4();
    await dynamoDb.send(
      new PutCommand({
        TableName: MAIN_TABLE,
        Item: {
          PK: 'CATALOG#SPECIES',
          SK: `SPECIES#${speciesId}`,
          speciesId,
          ...data,
        },
      }),
    );
  }
}

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
  process.env.COGNITO_USER_POOL_ID = 'us-east-1_test';
  process.env.COGNITO_CLIENT_ID = 'test-client-id';

  await createTestTable(MAIN_TABLE);
  await createTestTable(AI_PENDING_TABLE, true);
  await seedSpecies();
});

afterAll(async () => {
  try {
    await localDynamo.send(new DeleteTableCommand({ TableName: MAIN_TABLE }));
    await localDynamo.send(new DeleteTableCommand({ TableName: AI_PENDING_TABLE }));
  } catch {
    // Cleanup best-effort
  }
});

describe('v2 Auth', () => {
  it('rejects requests without Authorization header', async () => {
    const res = await request(app).get('/v2/areas');
    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Authorization');
  });

  it('rejects requests with invalid token', async () => {
    const res = await request(app)
      .get('/v2/areas')
      .set('Authorization', 'Bearer invalid-token');
    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Invalid or expired');
  });
});

describe('v2 Areas API', () => {
  let areaId: string;

  it('POST /v2/areas creates an area', async () => {
    const res = await request(app)
      .post('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({
        name: 'Backyard Garden',
        description: 'Sunny backyard area',
        soilType: 'loamy',
        slope: 'gentle',
        phMin: 6.0,
        phMax: 7.0,
        lightCondition: 'full sun',
      });

    expect(res.status).toBe(201);
    expect(res.body.areaId).toBeDefined();
    expect(res.body.name).toBe('Backyard Garden');
    expect(res.body.userId).toBe('user-001');
    // Terrain is stored alongside soil so a saved area can be replayed into
    // the AI endpoints without the client re-asking for it.
    expect(res.body.soilType).toBe('loamy');
    expect(res.body.slope).toBe('gentle');
    areaId = res.body.areaId;
  });

  it('POST /v2/areas requires name', async () => {
    const res = await request(app)
      .post('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ description: 'No name' });
    expect(res.status).toBe(400);
  });

  it('GET /v2/areas lists areas for user', async () => {
    const res = await request(app)
      .get('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body[0].userId).toBe('user-001');
  });

  it('GET /v2/areas scopes by user', async () => {
    const res = await request(app)
      .get('/v2/areas')
      .set('Authorization', `Bearer ${USER_2_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('GET /v2/areas/:areaId returns area detail', async () => {
    const res = await request(app)
      .get(`/v2/areas/${areaId}`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.areaId).toBe(areaId);
  });

  it('PATCH /v2/areas/:areaId updates area', async () => {
    const res = await request(app)
      .patch(`/v2/areas/${areaId}`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ name: 'Updated Garden', slope: 'steep' });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Updated Garden');
    // slope is on the update allowlist — without that entry the field would be
    // silently discarded on every edit.
    expect(res.body.slope).toBe('steep');
  });

  it('POST /v2/areas/:areaId/archive archives area', async () => {
    const createRes = await request(app)
      .post('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ name: 'To Archive' });

    const res = await request(app)
      .post(`/v2/areas/${createRes.body.areaId}/archive`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.isArchived).toBe(true);

    // Archived area should not appear in list
    const listRes = await request(app)
      .get('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);
    const ids = listRes.body.map((a: any) => a.areaId);
    expect(ids).not.toContain(createRes.body.areaId);
  });
});

describe('v2 Plants API', () => {
  let plantId: string;
  let areaId: string;
  let speciesId: string;

  beforeAll(async () => {
    // Create an area
    const areaRes = await request(app)
      .post('/v2/areas')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ name: 'Plant Test Area' });
    areaId = areaRes.body.areaId;

    // Get a species from catalog
    const speciesRes = await request(app).get('/v2/species?limit=1');
    speciesId = speciesRes.body.items[0].speciesId;
  });

  it('POST /v2/plants creates a plant', async () => {
    const res = await request(app)
      .post('/v2/plants')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({
        nickname: 'My Tomato',
        notes: 'Started from seed',
        speciesId,
        areaId,
      });

    expect(res.status).toBe(201);
    expect(res.body.nickname).toBe('My Tomato');
    expect(res.body.status).toBe('planned');
    plantId = res.body.plantId;
  });

  it('POST /v2/plants requires nickname', async () => {
    const res = await request(app)
      .post('/v2/plants')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ areaId });
    expect(res.status).toBe(400);
  });

  it('GET /v2/plants lists plants', async () => {
    const res = await request(app)
      .get('/v2/plants')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /v2/plants scopes by user', async () => {
    const res = await request(app)
      .get('/v2/plants')
      .set('Authorization', `Bearer ${USER_2_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('GET /v2/plants/:plantId returns plant with species', async () => {
    const res = await request(app)
      .get(`/v2/plants/${plantId}`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.plant).toBeDefined();
    expect(res.body.plant.plantId).toBe(plantId);
    expect(res.body.species).toBeDefined();
  });

  it('PATCH /v2/plants/:plantId updates plant', async () => {
    const res = await request(app)
      .patch(`/v2/plants/${plantId}`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ nickname: 'Big Tomato' });

    expect(res.status).toBe(200);
    expect(res.body.nickname).toBe('Big Tomato');
  });

  it('POST /v2/plants/:plantId/mark-planted transitions to planted', async () => {
    const res = await request(app)
      .post(`/v2/plants/${plantId}/mark-planted`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('planted');
    expect(res.body.plantedAt).toBeDefined();
  });

  it('POST /v2/plants/:plantId/mark-planted is idempotent', async () => {
    const res = await request(app)
      .post(`/v2/plants/${plantId}/mark-planted`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('planted');
  });
});

describe('v2 Species API', () => {
  it('GET /v2/species returns species list (no auth required)', async () => {
    const res = await request(app).get('/v2/species');

    expect(res.status).toBe(200);
    expect(res.body.items).toBeDefined();
    expect(res.body.items.length).toBeGreaterThan(0);
  });

  it('GET /v2/species?search=tomato filters by text', async () => {
    const res = await request(app).get('/v2/species?search=tomato');

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThanOrEqual(1);
    expect(res.body.items[0].commonName.toLowerCase()).toContain('tomato');
  });

  it('GET /v2/species/:speciesId returns species detail', async () => {
    const listRes = await request(app).get('/v2/species?limit=1');
    const id = listRes.body.items[0].speciesId;

    const res = await request(app).get(`/v2/species/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.speciesId).toBe(id);
  });

  it('GET /v2/species/:id returns 404 for missing', async () => {
    const res = await request(app).get(`/v2/species/${uuidv4()}`);
    expect(res.status).toBe(404);
  });
});

describe('v2 AI Analysis Workflow', () => {
  let plantId: string;

  beforeAll(async () => {
    const plantRes = await request(app)
      .post('/v2/plants')
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ nickname: 'AI Test Plant' });
    plantId = plantRes.body.plantId;
  });

  it('POST /v2/plants/:plantId/analyze runs AI pipeline', async () => {
    const res = await request(app)
      .post(`/v2/plants/${plantId}/analyze`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.plantId).toBe(plantId);
    expect(res.body.result).toBeDefined();
    expect(res.body.result.recognitionStatus).toBe('recognized');
    expect(res.body.result.species).toBeDefined();
    expect(res.body.result.condition).toBeDefined();
    expect(res.body.result.actions).toBeDefined();
    expect(res.body.pending).toBeDefined();
    expect(res.body.pending.createdAt).toBeDefined();
    expect(res.body.pending.expiresAt).toBeDefined();
  });

  it('POST /v2/plants/:plantId/analyze returns 404 for non-existent plant', async () => {
    const res = await request(app)
      .post(`/v2/plants/${uuidv4()}/analyze`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({});
    expect(res.status).toBe(404);
  });

  it('POST /v2/plants/:plantId/analyze is scoped by user', async () => {
    const res = await request(app)
      .post(`/v2/plants/${plantId}/analyze`)
      .set('Authorization', `Bearer ${USER_2_TOKEN}`)
      .send({});
    expect(res.status).toBe(404);
  });

  it('POST /v2/plants/:plantId/analysis/decision requires valid decision', async () => {
    const res = await request(app)
      .post(`/v2/plants/${plantId}/analysis/decision`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ decision: 'maybe' });
    expect(res.status).toBe(400);
  });

  it('POST /v2/plants/:plantId/analysis/decision accepts and applies AI result', async () => {
    // First run analysis to create a pending result
    await request(app)
      .post(`/v2/plants/${plantId}/analyze`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({});

    // Accept the result
    const res = await request(app)
      .post(`/v2/plants/${plantId}/analysis/decision`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ decision: 'accept' });

    expect(res.status).toBe(200);
    expect(res.body.state).toBeDefined();
    expect(res.body.state.ai).toBeDefined();
    expect(res.body.state.ai.recognitionStatus).toBe('recognized');
  });

  it('POST /v2/plants/:plantId/analysis/decision rejects and clears pending', async () => {
    // Run analysis first
    await request(app)
      .post(`/v2/plants/${plantId}/analyze`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({});

    // Reject the result
    const res = await request(app)
      .post(`/v2/plants/${plantId}/analysis/decision`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ decision: 'reject' });

    expect(res.status).toBe(200);
    expect(res.body.decision).toBe('rejected');

    // Trying to accept after reject should fail (no pending)
    const res2 = await request(app)
      .post(`/v2/plants/${plantId}/analysis/decision`)
      .set('Authorization', `Bearer ${USER_1_TOKEN}`)
      .send({ decision: 'accept' });
    expect(res2.status).toBe(404);
  });
});

describe('Health endpoint', () => {
  it('GET /health works without auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});
