/**
 * Route-level tests for the /v2/ai endpoints (F1 identify, F2 suggest,
 * F3 care-plan).
 *
 * Fully network- and database-free:
 *   - the Cognito verifier is mocked (same pattern as v2-api.test.ts);
 *   - dynamoService is mocked so the quota gate is scriptable;
 *   - NODE_ENV=test selects the deterministic mock AI provider, scripted per
 *     test via setMockAiScript (results, refusals, upstream failures).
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

/**
 * A real JPEG — photos now go through sharp before reaching the model, so a
 * placeholder base64 string would (correctly) be rejected as undecodable.
 * Kept small so it stays under the 1 KB cap this suite configures.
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

describe('/v2/ai auth', () => {
  it.each(['/v2/ai/identify', '/v2/ai/suggest', '/v2/ai/care-plan'])(
    'POST %s rejects requests without a token',
    async (path) => {
      const res = await request(app).post(path).send({});
      expect(res.status).toBe(401);
    },
  );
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
      .send({ photoBase64: 'aGVsbG8=', mediaType: 'image/tiff' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('mediaType');
  });

  it('rejects a photo without any mediaType', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: 'aGVsbG8=' });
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

  it('returns candidates sorted by matchScore desc, clamped to 0-100 ints', async () => {
    setMockAiScript([
      {
        kind: 'result',
        value: {
          candidates: [
            { ...mockCandidate(), name: 'Low', matchScore: 12.7 },
            { ...mockCandidate(), name: 'Overflow', matchScore: 130 },
            { ...mockCandidate(), name: 'Mid', matchScore: 55 },
          ],
        },
      },
    ]);

    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'big leaves with holes', locale: 'en' });

    expect(res.status).toBe(200);
    expect(res.body.candidates.map((c: { name: string }) => c.name)).toEqual([
      'Overflow',
      'Mid',
      'Low',
    ]);
    expect(res.body.candidates.map((c: { matchScore: number }) => c.matchScore)).toEqual([
      100, 55, 13,
    ]);
  });

  it('accepts a valid photo with whitelisted mediaType', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ photoBase64: realJpegBase64, mediaType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(res.body.candidates.length).toBeGreaterThan(0);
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
    await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({});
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

  it('returns candidates for a described area', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        areaName: 'Kitchen windowsill',
        areaDescription: 'South-facing, warm',
        existingPlants: ['Basil'],
        textNote: 'something low effort',
      });
    expect(res.status).toBe(200);
    expect(res.body.candidates.length).toBeGreaterThan(0);
    const scores = res.body.candidates.map((c: { matchScore: number }) => c.matchScore);
    expect(scores).toEqual([...scores].sort((a: number, b: number) => b - a));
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
      .send({ plant: { name: 'Monstera', species: 'Monstera deliciosa' }, locale: 'en' });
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
              times_per_week: 5, // must be nulled — wrong field for this pattern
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
              time_of_day: 'morning', // malformed — must fall back to 09:00
            },
          ],
        },
      },
    ]);

    const res = await request(app)
      .post('/v2/ai/care-plan')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ plant: { name: 'Monstera' } });

    expect(res.status).toBe(200);
    const [watering, feeding] = res.body.reminders;
    expect(watering.every_n_weeks).toBe(1);
    expect(watering.times_per_week).toBeNull();
    expect(feeding.times_per_week).toBe(7);
    expect(feeding.every_n_weeks).toBeNull();
    expect(feeding.time_of_day).toBe('09:00');
  });
});

describe('/v2/ai v3 local conditions', () => {
  const OUTDOOR = {
    setting: 'outdoor',
    outdoor: { climateZone: { system: 'USDA', zone: '7b' }, windExposure: 'windy' },
  };
  const INDOOR = { setting: 'indoor', indoor: { humidity: { level: 'humid', percent: 65 } } };

  it('stamps schemaVersion 3 on identify and suggest responses', async () => {
    for (const [path, body] of [
      ['/v2/ai/identify', { textNote: 'big leaves' }],
      ['/v2/ai/suggest', {}],
    ] as const) {
      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);
      expect(res.status).toBe(200);
      expect(res.body.schemaVersion).toBe(3);
    }
  });

  it('returns the winter and container blocks for an outdoor request', async () => {
    setMockAiScript([{ kind: 'result', value: { candidates: [mockCandidate()] } }]);
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'shrub in the border', conditions: OUTDOOR });

    expect(res.status).toBe(200);
    const care = res.body.candidates[0].care;
    expect(care.winter.survivesWinterOutdoors).toBe(true);
    expect(care.container.potSuitable).toBe(true);
    expect(care.container.minPot.diameterCm).toBe(30);
    // Humidity boosting is an indoor-only intervention.
    expect(care.humidity.boost).toBeNull();
  });

  it('nulls the outdoor-only blocks for an indoor request', async () => {
    setMockAiScript([{ kind: 'result', value: { candidates: [mockCandidate()] } }]);
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'plant on my desk', conditions: INDOOR });

    expect(res.status).toBe(200);
    const care = res.body.candidates[0].care;
    expect(care.winter).toBeNull();
    expect(care.container).toBeNull();
    expect(care.humidity.boost).toBe('none');
  });

  it('rejects a malformed conditions object without consuming quota', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'x', conditions: { setting: 'greenhouse' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('conditions.setting');
    expect(quotaMock).not.toHaveBeenCalled();
  });

  it('rejects an indoor setting carrying outdoor conditions', async () => {
    const res = await request(app)
      .post('/v2/ai/identify')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ textNote: 'x', conditions: { ...INDOOR, outdoor: OUTDOOR.outdoor } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('must be omitted');
  });

  it('rejects a placement branch that contradicts the setting', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        conditions: INDOOR,
        placement: { outdoor: { directSunHours: 6, sunDirection: 'S' } },
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('conflicts');
    expect(quotaMock).not.toHaveBeenCalled();
  });

  it('accepts a full suggest payload with placement and constraints', async () => {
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
          },
        },
        constraints: { petSafeRequired: true, potOnly: true, maxHeightCm: 150, effort: 'low' },
      });
    expect(res.status).toBe(200);
    expect(res.body.schemaVersion).toBe(3);
  });

  it('drops candidates violating a hard constraint', async () => {
    const toxic = mockCandidate();
    toxic.name = 'Toxic';
    toxic.care.toxicity = {
      toxicToCats: true,
      toxicToDogs: true,
      toxicToHumans: false,
      notes: 'Toxic to pets.',
    };
    setMockAiScript([{ kind: 'result', value: { candidates: [toxic, mockCandidate()] } }]);

    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ conditions: OUTDOOR, constraints: { petSafeRequired: true } });

    expect(res.status).toBe(200);
    expect(res.body.candidates.map((c: { name: string }) => c.name)).toEqual(['Candidate']);
  });

  it('downsizes an oversized photo instead of rejecting it', async () => {
    // Bigger than the configured 2048 cap in both dimensions. The size cap for
    // this suite is 1 KB of base64, so raise it for this one request.
    process.env.PLANTS_AI_MAX_PHOTO_B64_BYTES = String(20 * 1024 * 1024);
    resetAiConfig();
    try {
      const big = (
        await sharp({
          create: { width: 3000, height: 2250, channels: 3, background: '#2e7d32' },
        })
          .jpeg({ quality: 80 })
          .toBuffer()
      ).toString('base64');

      const res = await request(app)
        .post('/v2/ai/identify')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ photoBase64: big, mediaType: 'image/png' });

      expect(res.status).toBe(200);
    } finally {
      process.env.PLANTS_AI_MAX_PHOTO_B64_BYTES = '1024';
      resetAiConfig();
    }
  });

  it('rejects malformed constraints', async () => {
    const res = await request(app)
      .post('/v2/ai/suggest')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ constraints: { effort: 'extreme' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('constraints.effort');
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

function mockCandidate() {
  return {
    name: 'Candidate',
    species: 'Testus plantus',
    matchScore: 50,
    notes: '',
    watering: 'Weekly.',
    light: 'Bright indirect.',
    otherCare: '',
    difficulty: 'Easy',
    heightRange: '10–20 cm',
    soilType: 'Loam',
    phMin: 6,
    phMax: 7,
    phDescriptor: 'neutral',
    care: {
      watering: {
        need: 'moderate',
        patternType: 'EVERY_N_DAYS',
        everyNDays: 7,
        timesPerWeek: null,
        winterFactor: 2,
        amount: 'thorough',
        method: 'soak_and_dry',
        checkBeforeWatering: 'Top 2 cm dry.',
      },
      sun: {
        category: 'partial_sun',
        minDirectHours: 3,
        maxDirectHours: 6,
        toleratesMiddaySun: true,
      },
      soil: {
        types: ['loam'],
        drainage: 'well_drained',
        phMin: 6,
        phMax: 7,
        phDescriptor: 'neutral',
        amendment: null,
      },
      humidity: { preferred: 'average', toleratesDryAir: true, boost: 'none' },
      temperature: { idealMinC: 15, idealMaxC: 25, survivalMinC: -10 },
      // `notes` is widened so tests can swap in a toxic variant.
      toxicity: {
        toxicToCats: false,
        toxicToDogs: false,
        toxicToHumans: false,
        notes: null as string | null,
      },
      winter: {
        survivesWinterOutdoors: true,
        hardyToZone: '5b',
        needsCover: false,
        coverMethod: null,
        canOverwinterIndoors: null,
        overwintering: null,
        borderline: false,
      },
      container: {
        potSuitable: true,
        minPot: { diameterCm: 30, depthCm: 25, volumeL: 15 },
        frostProofPotNeeded: true,
        notes: null,
      },
    },
    disambiguation: null,
  };
}
