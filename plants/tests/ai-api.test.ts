/**
 * Route-level tests for the /v2/ai endpoints (contract v4).
 *
 * Fully network- and database-free:
 *   - the Cognito verifier is mocked (same pattern as v2-api.test.ts);
 *   - dynamoService is mocked so the quota gate is scriptable;
 *   - NODE_ENV=test selects the deterministic mock AI provider, scripted per test
 *     via setMockAiScript.
 *
 * The emphasis here is on the ordering guarantees a client depends on: validation
 * before quota, photo decoding before quota, and the shape of every error.
 */
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.COGNITO_USER_POOL_ID = 'us-east-1_test';
process.env.COGNITO_CLIENT_ID = 'test-client-id';
// Keep the oversize-photo test cheap: cap accepted base64 at 1 KB.
process.env.PLANTS_AI_MAX_PHOTO_B64_BYTES = '1024';

jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: () => ({
      verify: async (token: string) => {
        if (token === 'valid-token-user-1') {
          return { sub: 'user-001', email: 'user1@test.com' };
        }
        throw new Error('Invalid token');
      },
    }),
  },
}));

jest.mock('../src/services/dynamoService', () => ({
  checkAndIncrementQuota: jest.fn(async () => ({ allowed: true, used: 1, limit: 20 })),
}));

import sharp from 'sharp';
import app from '../src/app';
import * as dynamo from '../src/services/dynamoService';
import { resetAiConfig } from '../src/config/ai';
import { resetAiService, setMockAiScript } from '../src/services/aiService';

const TOKEN = 'valid-token-user-1';
const quotaMock = dynamo.checkAndIncrementQuota as jest.Mock;

const INDOOR = { setting: 'indoor', indoor: { humidity: { level: 'humid', percent: 65 } } };
const OUTDOOR = {
  setting: 'outdoor',
  outdoor: {
    climateZone: { system: 'USDA', zone: '7b' },
    windExposure: 'windy',
    soilTexture: 'clay',
    soilPh: 'alkaline',
    drainage: 'slow',
    floodsSeasonally: true,
    coastal: false,
  },
};

/**
 * A real JPEG — photos go through sharp before reaching the model, so a
 * placeholder base64 string would (correctly) be rejected as undecodable.
 */
let realJpegBase64: string;

beforeAll(async () => {
  const buf = await sharp({
    create: { width: 16, height: 16, channels: 3, background: '#2e7d32' },
  })
    .jpeg({ quality: 60 })
    .toBuffer();
  realJpegBase64 = buf.toString('base64');
});

beforeEach(() => {
  resetAiConfig();
  resetAiService();
  quotaMock.mockClear();
  quotaMock.mockImplementation(async () => ({ allowed: true, used: 1, limit: 20 }));
});

const ALL_ENDPOINTS = [
  '/v2/ai/identify',
  '/v2/ai/suggest',
  '/v2/ai/plant-profile',
  '/v2/ai/care-plan',
];

describe('/v2/ai auth', () => {
  it.each(ALL_ENDPOINTS)('POST %s rejects requests without a token', async (path) => {
    const res = await request(app).post(path).send({});
    expect(res.status).toBe(401);
  });
});

describe('POST /v2/ai/identify (F1)', () => {
  it('requires at least one of photoBase64, textNote, voiceTranscript', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ locale: 'en' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('at least one');
  });

  it('rejects a photo without a whitelisted mediaType', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: realJpegBase64, mediaType: 'image/tiff' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('mediaType');
  });

  it('rejects an oversized photo', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: 'A'.repeat(2048), mediaType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('limit');
  });

  it('rejects an undecodable photo with 400, without consuming quota', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: 'aGVsbG8=', mediaType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Could not decode image');
    expect(quotaMock).not.toHaveBeenCalled();
  });

  it('returns schemaVersion 4, an outcome and certainty-scored candidates', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'aromatic grey-leaved shrub', conditions: OUTDOOR });

    expect(res.status).toBe(200);
    expect(res.body.schemaVersion).toBe(4);
    expect(res.body.outcome).toBe('identified');
    expect(res.body.candidates.length).toBeGreaterThan(0);

    const first = res.body.candidates[0];
    expect(first.certainty.band).toBe('very_high');
    // Identify never populates the suggest-only score.
    expect(first.match).toBeNull();
    expect(first.identity.botanicalName).toBe('Lavandula angustifolia');
  });

  it('reports "uncertain" with guidance when nothing clears the certainty floor', async () => {
    setMockAiScript([
      {
        kind: 'result',
        value: {
          outcome: 'identified',
          candidates: [
            {
              identity: {
                commonName: 'Something',
                alsoKnownAs: [],
                botanicalName: 'Genus species',
                genus: 'Genus',
                family: 'Fam',
                cultivar: null,
              },
              certainty: { score: 12, band: 'medium' },
              match: null,
              headline: 'A guess.',
              difficulty: 'Easy',
              plantType: 'shrub',
              lifecycle: 'perennial',
              foliageRetention: 'evergreen',
              growthRate: 'moderate',
              spreadHabit: 'clumping',
              size: {
                matureHeightCm: { min: 10, max: 20 },
                matureSpreadCm: { min: 10, max: 20 },
                spreadIndefinite: false,
                yearsToMature: 2,
                supportRequired: false,
                plantingSpacingCm: 20,
              },
              sun: {
                outdoor: 'full_sun',
                indoor: null,
                minDirectHours: 6,
                maxDirectHours: null,
                toleratesMiddaySun: true,
                note: null,
              },
              soil: {
                texturesTolerated: ['loam'],
                drainageTolerated: ['average'],
                phTolerated: ['neutral'],
                phPreferred: 'neutral',
              },
              wateringNeed: 'moderate',
              safety: {
                toxicToCats: false,
                toxicToDogs: false,
                toxicToHumans: false,
                thorny: false,
                notes: null,
              },
              hardiness: null,
              potSuitable: true,
              disambiguation: null,
            },
          ],
          guidance: null,
        },
      },
    ]);

    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'a green thing', conditions: OUTDOOR });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('uncertain');
    expect(res.body.candidates).toEqual([]);
    expect(typeof res.body.guidance).toBe('string');
  });

  it('accepts a valid photo with whitelisted mediaType', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: realJpegBase64, mediaType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(res.body.candidates.length).toBeGreaterThan(0);
  });

  it('maps a model refusal to 422 with the standard envelope', async () => {
    setMockAiScript([{ kind: 'refusal' }]);
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'something' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'The AI could not process this request' });
  });

  it('maps an upstream failure to 502 with the standard envelope', async () => {
    setMockAiScript([{ kind: 'error' }]);
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'something' });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'AI service unavailable' });
  });

  it('returns 429 when the daily quota is exhausted, without calling the model', async () => {
    quotaMock.mockImplementation(async () => ({ allowed: false, used: 20, limit: 20 }));
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'something' });
    expect(res.status).toBe(429);
    expect(res.body.error).toContain('quota');
    expect(res.body.limit).toBe(20);
  });

  it('does not consume quota on validation failures', async () => {
    await request(app).post('/v2/ai/identify').set('Authorization', `Bearer ${TOKEN}`).send({});
    expect(quotaMock).not.toHaveBeenCalled();
  });
});

describe('POST /v2/ai/suggest (F2)', () => {
  it('works with an empty body (all fields optional)', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.schemaVersion).toBe(4);
    expect(Array.isArray(res.body.candidates)).toBe(true);
  });

  it('rejects a non-array existingPlants', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ existingPlants: 'monstera' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('existingPlants');
  });

  it('returns match-scored candidates sorted best first', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ areaName: 'Front border', conditions: OUTDOOR, textNote: 'something low effort' });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ok');
    const scores = res.body.candidates.map((c: { match: { score: number } }) => c.match.score);
    expect(scores).toEqual([...scores].sort((a: number, b: number) => b - a));
    // Suggest never populates the identify-only fields.
    expect(res.body.candidates[0].certainty).toBeNull();
    expect(res.body.candidates[0].disambiguation).toBeNull();
  });

  it('accepts a full payload with placement, space and constraints', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        areaName: 'Front border',
        conditions: OUTDOOR,
        placement: {
          outdoor: {
            directSunHours: 6,
            sunDirection: 'SW',
            windOverride: 'sheltered',
            temperatureOffset: { direction: 'warmer', approxC: 2 },
            availableWidthCm: 200,
            availableHeightCm: 180,
          },
        },
        constraints: {
          petSafeRequired: true,
          childSafeRequired: true,
          potOnly: true,
          evergreenRequired: true,
          excludeRunners: true,
          maxHeightCm: 150,
          maxSpreadCm: 120,
          effort: 'low',
          purpose: ['flowering', 'fragrant'],
          preferredPlantTypes: ['shrub', 'perennial'],
        },
      });
    expect(res.status).toBe(200);
    expect(res.body.schemaVersion).toBe(4);
  });

  it('returns no_matches with guidance when a hard constraint excludes everything', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      // The mock lavender is 40-60 cm tall, so a 10 cm cap excludes everything.
      .send({ conditions: OUTDOOR, constraints: { maxHeightCm: 10 } });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('no_matches');
    expect(res.body.candidates).toEqual([]);
    expect(res.body.guidance).toContain('height limit');
  });

  it('rejects malformed constraints and conditions before spending quota', async () => {
    for (const body of [
      { constraints: { effort: 'extreme' } },
      { constraints: { purpose: ['teleporting'] } },
      { conditions: { setting: 'greenhouse' } },
      { conditions: { ...INDOOR, outdoor: OUTDOOR.outdoor } },
      { conditions: INDOOR, placement: { outdoor: { directSunHours: 6, sunDirection: 'S' } } },
    ]) {
      const res = await request(app)
        .post('/v2/ai/suggest')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);
      expect(res.status).toBe(400);
    }
    expect(quotaMock).not.toHaveBeenCalled();
  });

  it('rejects unknown outdoor soil/drainage values', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        conditions: {
          setting: 'outdoor',
          outdoor: {
            climateZone: { system: 'USDA', zone: '7b' },
            windExposure: 'normal',
            soilTexture: 'volcanic',
          },
        },
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('soilTexture');
  });
});

describe('POST /v2/ai/plant-profile (F4)', () => {
  it('requires a botanical or common name', async () => {
    const res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ conditions: OUTDOOR });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('botanicalName');
    expect(quotaMock).not.toHaveBeenCalled();
  });

  it('rejects a non-string or empty name', async () => {
    for (const body of [{ botanicalName: 42 }, { botanicalName: '   ' }, { commonName: '' }]) {
      const res = await request(app)
        .post('/v2/ai/plant-profile')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);
      expect(res.status).toBe(400);
    }
  });

  it('returns a full profile for an outdoor perennial', async () => {
    const res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ botanicalName: 'Lavandula angustifolia', conditions: OUTDOOR });

    expect(res.status).toBe(200);
    expect(res.body.schemaVersion).toBe(4);

    const p = res.body.profile;
    expect(p.identity.botanicalName).toBe('Lavandula angustifolia');
    // Reminder-ready watering.
    expect(p.watering.patternType).toBe('EVERY_N_DAYS');
    expect(p.watering.everyNDays).toBe(14);
    expect(p.watering.timesPerWeek).toBeNull();
    // Outdoor perennial → hardiness present, frost-proof pot flag meaningful.
    expect(p.hardiness).not.toBeNull();
    expect(p.container.frostProofPotNeeded).toBe(true);
    // Outdoors → no indoor-only humidity intervention.
    expect(p.humidity.boost).toBeNull();
    expect(p.flowering.seasons).toContain('summer');
    expect(p.plantingSeasons).toEqual(['spring', 'autumn']);
  });

  it('nulls outdoor-only fields when asked about the same plant indoors', async () => {
    const res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ botanicalName: 'Lavandula angustifolia', conditions: INDOOR });

    expect(res.status).toBe(200);
    const p = res.body.profile;
    expect(p.hardiness).toBeNull();
    expect(p.container.frostProofPotNeeded).toBeNull();
    // Pot sizing still matters indoors — every houseplant is potted.
    expect(p.container.minPot).not.toBeNull();
    expect(p.sun.outdoor).toBeNull();
  });

  it('maps refusal and upstream failure the same way as the other endpoints', async () => {
    setMockAiScript([{ kind: 'refusal' }]);
    let res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ botanicalName: 'Lavandula angustifolia' });
    expect(res.status).toBe(422);

    setMockAiScript([{ kind: 'error' }]);
    res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ botanicalName: 'Lavandula angustifolia' });
    expect(res.status).toBe(502);
  });

  it('counts against the shared daily quota', async () => {
    quotaMock.mockImplementation(async () => ({ allowed: false, used: 20, limit: 20 }));
    const res = await request(app)
      .post('/v2/ai/plant-profile')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ botanicalName: 'Lavandula angustifolia' });
    expect(res.status).toBe(429);
  });
});

describe('POST /v2/ai/care-plan (F3)', () => {
  it('requires plant to be a non-null object', async () => {
    for (const plant of [undefined, null, 'monstera', 42, ['a']]) {
      const res = await request(app)
        .post('/v2/ai/care-plan')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ plant });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('plant');
    }
  });

  it('returns a plan summary and reminders', async () => {
    const res = await request(app)
      .post('/v2/ai/care-plan')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ plant: { name: 'Lavender' }, conditions: OUTDOOR, locale: 'en' });
    expect(res.status).toBe(200);
    expect(typeof res.body.plan_summary).toBe('string');
    expect(res.body.reminders.length).toBeGreaterThanOrEqual(1);
  });

  it('clamps dangerous cadences from the model before responding', async () => {
    setMockAiScript([
      {
        kind: 'result',
        value: {
          plan_summary: 'Plan with cadences the client must never see raw.',
          reminders: [
            {
              category: 'watering',
              short_name: 'Water',
              description: 'Water it.',
              pattern_type: 'EVERY_N_WEEKS',
              every_n_weeks: 0, // would freeze the client's occurrence generator
              times_per_week: 5, // wrong field for this pattern
              start_month_day: '01-01',
              end_month_day: '12-31',
              time_of_day: '09:00',
            },
            {
              category: 'fertilizing',
              short_name: 'Feed',
              description: 'Feed it.',
              pattern_type: 'TIMES_PER_WEEK',
              every_n_weeks: 2,
              times_per_week: 9, // above the 1-7 range
              start_month_day: '03-01',
              end_month_day: '09-30',
              time_of_day: 'morning', // malformed
            },
          ],
        },
      },
    ]);

    const res = await request(app)
      .post('/v2/ai/care-plan')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ plant: { name: 'Lavender' } });

    expect(res.status).toBe(200);
    const [watering, feeding] = res.body.reminders;
    expect(watering.every_n_weeks).toBe(1);
    expect(watering.times_per_week).toBeNull();
    expect(feeding.times_per_week).toBe(7);
    expect(feeding.every_n_weeks).toBeNull();
    expect(feeding.time_of_day).toBe('09:00');
  });
});

describe('/v2/ai body handling', () => {
  it('returns the JSON error envelope for malformed JSON bodies', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Request body is not valid JSON' });
  });
});
