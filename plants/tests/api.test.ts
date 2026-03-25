import request from 'supertest';
import { DataSource } from 'typeorm';
import app from '../src/app';
import { AppDataSource } from '../src/config/database';
import { Area } from '../src/entities/Area';
import { Plant } from '../src/entities/Plant';
import { PlantSpecies } from '../src/entities/PlantSpecies';
import { speciesSeedData } from '../src/seeds/speciesData';

const DEVICE_ID = 'test-device-001';
const OTHER_DEVICE = 'test-device-002';

let testDs: DataSource;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';

  // Replace AppDataSource internals with test DB
  testDs = new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USERNAME || 'plantera',
    password: process.env.DB_PASSWORD || 'plantera_secret',
    database: 'plantera_test',
    entities: [Area, Plant, PlantSpecies],
    synchronize: true,
    dropSchema: true,
  });

  await testDs.initialize();

  // Monkey-patch AppDataSource to use test connection
  Object.defineProperty(AppDataSource, 'isInitialized', { get: () => testDs.isInitialized });
  (AppDataSource as any).getRepository = (entity: any) => testDs.getRepository(entity);
  (AppDataSource as any).manager = testDs.manager;

  // Seed species
  const speciesRepo = testDs.getRepository(PlantSpecies);
  const entities = speciesSeedData.map((d) => speciesRepo.create(d));
  await speciesRepo.save(entities);
});

afterAll(async () => {
  if (testDs?.isInitialized) {
    await testDs.destroy();
  }
});

describe('Health', () => {
  it('GET /health returns ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('Areas API', () => {
  let areaId: string;

  it('requires X-Device-Id header', async () => {
    const res = await request(app).post('/api/v1/areas').send({ name: 'Test' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('X-Device-Id');
  });

  it('POST /api/v1/areas creates an area', async () => {
    const res = await request(app)
      .post('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID)
      .send({
        name: 'Backyard Garden',
        description: 'Sunny backyard area',
        soilType: 'loamy',
        phMin: 6.0,
        phMax: 7.0,
        lightCondition: 'full sun',
      });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.name).toBe('Backyard Garden');
    expect(res.body.deviceId).toBe(DEVICE_ID);
    areaId = res.body.id;
  });

  it('POST /api/v1/areas requires name', async () => {
    const res = await request(app)
      .post('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID)
      .send({ description: 'No name' });

    expect(res.status).toBe(400);
  });

  it('GET /api/v1/areas lists areas for device', async () => {
    const res = await request(app)
      .get('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body[0].deviceId).toBe(DEVICE_ID);
  });

  it('GET /api/v1/areas scopes by device', async () => {
    const res = await request(app)
      .get('/api/v1/areas')
      .set('X-Device-Id', OTHER_DEVICE);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('GET /api/v1/areas/:areaId returns area detail', async () => {
    const res = await request(app)
      .get(`/api/v1/areas/${areaId}`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(areaId);
  });

  it('GET /api/v1/areas/:areaId with includePlants', async () => {
    const res = await request(app)
      .get(`/api/v1/areas/${areaId}?includePlants=true`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.plants).toBeDefined();
    expect(Array.isArray(res.body.plants)).toBe(true);
  });

  it('PATCH /api/v1/areas/:areaId updates area', async () => {
    const res = await request(app)
      .patch(`/api/v1/areas/${areaId}`)
      .set('X-Device-Id', DEVICE_ID)
      .send({ name: 'Updated Garden' });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Updated Garden');
  });

  it('POST /api/v1/areas/:areaId/archive archives area', async () => {
    // Create a separate area to archive
    const createRes = await request(app)
      .post('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID)
      .send({ name: 'To Archive' });

    const res = await request(app)
      .post(`/api/v1/areas/${createRes.body.id}/archive`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.archived).toBe(true);

    // Archived area should not appear in list
    const listRes = await request(app)
      .get('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID);
    const ids = listRes.body.map((a: any) => a.id);
    expect(ids).not.toContain(createRes.body.id);
  });
});

describe('Plants API', () => {
  let plantId: string;
  let areaId: string;
  let speciesId: string;

  beforeAll(async () => {
    // Create an area for plant tests
    const areaRes = await request(app)
      .post('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID)
      .send({ name: 'Plant Test Area' });
    areaId = areaRes.body.id;

    // Get a species
    const speciesRes = await request(app).get('/api/v1/species?limit=1');
    speciesId = speciesRes.body.items[0].id;
  });

  it('POST /api/v1/plants creates a plant', async () => {
    const res = await request(app)
      .post('/api/v1/plants')
      .set('X-Device-Id', DEVICE_ID)
      .send({
        nickname: 'My Tomato',
        notes: 'Started from seed',
        speciesId,
        areaId,
      });

    expect(res.status).toBe(201);
    expect(res.body.nickname).toBe('My Tomato');
    expect(res.body.status).toBe('planned');
    plantId = res.body.id;
  });

  it('POST /api/v1/plants requires nickname', async () => {
    const res = await request(app)
      .post('/api/v1/plants')
      .set('X-Device-Id', DEVICE_ID)
      .send({ areaId });

    expect(res.status).toBe(400);
  });

  it('GET /api/v1/plants lists plants', async () => {
    const res = await request(app)
      .get('/api/v1/plants')
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/v1/plants?status=planned filters by status', async () => {
    const res = await request(app)
      .get('/api/v1/plants?status=planned')
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    res.body.forEach((p: any) => expect(p.status).toBe('planned'));
  });

  it('GET /api/v1/plants scopes by device', async () => {
    const res = await request(app)
      .get('/api/v1/plants')
      .set('X-Device-Id', OTHER_DEVICE);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('GET /api/v1/plants/:plantId returns plant with species', async () => {
    const res = await request(app)
      .get(`/api/v1/plants/${plantId}`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.plant).toBeDefined();
    expect(res.body.plant.id).toBe(plantId);
    expect(res.body.species).toBeDefined();
    expect(res.body.species.id).toBe(speciesId);
  });

  it('PATCH /api/v1/plants/:plantId updates plant', async () => {
    const res = await request(app)
      .patch(`/api/v1/plants/${plantId}`)
      .set('X-Device-Id', DEVICE_ID)
      .send({ nickname: 'Big Tomato' });

    expect(res.status).toBe(200);
    expect(res.body.nickname).toBe('Big Tomato');
  });

  it('POST /api/v1/plants/:plantId/mark-planted transitions to planted', async () => {
    const res = await request(app)
      .post(`/api/v1/plants/${plantId}/mark-planted`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('planted');
    expect(res.body.plantedAt).toBeDefined();
  });

  it('POST /api/v1/plants/:plantId/mark-planted is idempotent', async () => {
    const res = await request(app)
      .post(`/api/v1/plants/${plantId}/mark-planted`)
      .set('X-Device-Id', DEVICE_ID);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('planted');
  });
});

describe('Species API', () => {
  it('GET /api/v1/species returns species list', async () => {
    const res = await request(app).get('/api/v1/species');

    expect(res.status).toBe(200);
    expect(res.body.items).toBeDefined();
    expect(res.body.items.length).toBeGreaterThan(0);
  });

  it('GET /api/v1/species?search=tomato filters by text', async () => {
    const res = await request(app).get('/api/v1/species?search=tomato');

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThanOrEqual(1);
    expect(res.body.items[0].commonName.toLowerCase()).toContain('tomato');
  });

  it('GET /api/v1/species?limit=2 limits results', async () => {
    const res = await request(app).get('/api/v1/species?limit=2');

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeLessThanOrEqual(2);
  });

  it('GET /api/v1/species/:speciesId returns species detail', async () => {
    const listRes = await request(app).get('/api/v1/species?limit=1');
    const id = listRes.body.items[0].id;

    const res = await request(app).get(`/api/v1/species/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(id);
    expect(res.body.commonName).toBeDefined();
  });

  it('GET /api/v1/species/:id returns 404 for missing', async () => {
    const res = await request(app).get('/api/v1/species/00000000-0000-0000-0000-000000000000');
    expect(res.status).toBe(404);
  });
});

describe('Plant Suggestions API', () => {
  let areaId: string;

  beforeAll(async () => {
    const areaRes = await request(app)
      .post('/api/v1/areas')
      .set('X-Device-Id', DEVICE_ID)
      .send({
        name: 'Sunny Loam Bed',
        soilType: 'loamy',
        phMin: 6.0,
        phMax: 7.0,
        lightCondition: 'full sun',
      });
    areaId = areaRes.body.id;
  });

  it('POST /api/v1/plant-suggestions/search returns suggestions', async () => {
    const res = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ pageSize: 5 });

    expect(res.status).toBe(200);
    expect(res.body.items).toBeDefined();
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.length).toBeLessThanOrEqual(5);

    const item = res.body.items[0];
    expect(item.speciesId).toBeDefined();
    expect(item.displayName).toBeDefined();
    expect(item.matchScore).toBeGreaterThanOrEqual(0);
    expect(item.matchScore).toBeLessThanOrEqual(1);
    expect(item.matchReasons).toBeDefined();
  });

  it('POST /api/v1/plant-suggestions/search with queryText filters results', async () => {
    const res = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ queryText: 'tomato' });

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThanOrEqual(1);
    expect(res.body.items[0].displayName.toLowerCase()).toContain('tomato');
  });

  it('POST /api/v1/plant-suggestions/search with areaId uses area conditions', async () => {
    const res = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ areaId, pageSize: 5 });

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);

    // Items should have match reasons related to soil/light
    const allReasons = res.body.items.flatMap((i: any) => i.matchReasons);
    const hasEnvReason = allReasons.some(
      (r: string) => r.includes('soil') || r.includes('light') || r.includes('pH'),
    );
    expect(hasEnvReason).toBe(true);
  });

  it('POST /api/v1/plant-suggestions/search with environmentOverride', async () => {
    const res = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({
        environmentOverride: {
          soilType: 'sandy',
          lightCondition: 'full sun',
          phMin: 6.5,
          phMax: 7.5,
        },
        pageSize: 5,
      });

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
  });

  it('POST /api/v1/plant-suggestions/search supports pagination', async () => {
    const res1 = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ pageSize: 3 });

    expect(res1.status).toBe(200);
    expect(res1.body.items.length).toBe(3);
    expect(res1.body.nextCursor).toBeDefined();

    const res2 = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ pageSize: 3, cursor: res1.body.nextCursor });

    expect(res2.status).toBe(200);
    expect(res2.body.items.length).toBeGreaterThan(0);

    // Items should be different
    const ids1 = res1.body.items.map((i: any) => i.speciesId);
    const ids2 = res2.body.items.map((i: any) => i.speciesId);
    const overlap = ids1.filter((id: string) => ids2.includes(id));
    expect(overlap.length).toBe(0);
  });

  it('suggestions include soil/pH data', async () => {
    const res = await request(app)
      .post('/api/v1/plant-suggestions/search')
      .set('X-Device-Id', DEVICE_ID)
      .send({ queryText: 'lavender' });

    expect(res.status).toBe(200);
    const item = res.body.items[0];
    expect(item.soilType).toBeDefined();
    expect(item.phMin).toBeDefined();
    expect(item.phMax).toBeDefined();
    expect(item.lightPreference).toBeDefined();
  });
});
