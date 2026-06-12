import request from 'supertest';
import app from '../src/app';
import { resetConfig } from '../src/config';
import { resetRateLimit } from '../src/middleware/rateLimit';

// A tiny valid base64 image payload (not a real image — the v1 engine never
// decodes pixels, it only validates the reference).
const TINY_B64 = Buffer.from('fake-bytes').toString('base64');

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    recipe: {
      name: 'Weekend sourdough',
      breadType: 'sourdough',
      hydrationPct: 75,
      leavening: { type: 'sourdough', amountPct: 20 },
      saltPct: 2,
    },
    stagePhotos: [{ stage: 'crumb', imageRef: { base64: TINY_B64 }, caption: 'looks ok' }],
    ...overrides,
  };
}

beforeEach(() => {
  // Default test engine is 'mock'; ensure a clean config each test.
  delete process.env.BREAD_ANALYSIS_ENGINE;
  delete process.env.BREAD_APP_KEYS;
  delete process.env.BREAD_AUTH_REQUIRED;
  delete process.env.BREAD_RATE_LIMIT_ENABLED;
  resetConfig();
  resetRateLimit();
});

describe('Health', () => {
  it('GET /health works without auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('bread-api');
  });
});

describe('POST /v1/bake-analysis — contract (mock engine)', () => {
  it('returns a completed analysis envelope', async () => {
    const res = await request(app).post('/v1/bake-analysis').send(validBody());

    expect(res.status).toBe(200);
    expect(res.body.analysisId).toBeDefined();
    expect(res.body.status).toBe('completed');
    expect(res.body.generatedAt).toBeDefined();
    expect(res.body.engine).toEqual({ name: 'mock', version: '1.0.0' });
    expect(res.body.stagesAnalyzed).toEqual(['crumb']);
    expect(res.body.result.summary).toBeDefined();
    expect(Array.isArray(res.body.result.hints)).toBe(true);
    expect(Array.isArray(res.body.result.warnings)).toBe(true);

    const hint = res.body.result.hints[0];
    expect(hint).toMatchObject({
      code: expect.any(String),
      severity: expect.any(String),
      observation: expect.any(String),
      likelyCause: expect.any(String),
      suggestedAdjustment: expect.any(String),
      confidence: expect.any(Number),
    });
    expect(hint.evidence).toBeDefined();
  });

  it('accepts an image passed by URL reference', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(
        validBody({
          stagePhotos: [
            { stage: 'baked', imageRef: { url: 'https://example.com/loaf.jpg' } },
          ],
        }),
      );
    expect(res.status).toBe(200);
    expect(res.body.stagesAnalyzed).toEqual(['baked']);
  });

  it('accepts partial stage coverage (multiple stages)', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(
        validBody({
          stagePhotos: [
            { stage: 'shaped', imageRef: { url: 'https://example.com/a.jpg' } },
            { stage: 'crumb', imageRef: { url: 'https://example.com/b.jpg' } },
          ],
        }),
      );
    expect(res.status).toBe(200);
    expect(res.body.stagesAnalyzed).toEqual(['shaped', 'crumb']);
  });
});

describe('POST /v1/bake-analysis — validation', () => {
  it('rejects a non-object body', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .set('Content-Type', 'application/json')
      .send('"a string"');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });

  it('requires recipe', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({ stagePhotos: [{ stage: 'crumb', imageRef: { base64: TINY_B64 } }] });
    expect(res.status).toBe(400);
    expect(res.body.details.some((d: any) => d.field === 'recipe')).toBe(true);
  });

  it('requires a non-empty stagePhotos array', async () => {
    const res = await request(app).post('/v1/bake-analysis').send({ recipe: {}, stagePhotos: [] });
    expect(res.status).toBe(400);
    expect(res.body.details.some((d: any) => d.field === 'stagePhotos')).toBe(true);
  });

  it('rejects an unknown stage id', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(validBody({ stagePhotos: [{ stage: 'frosting', imageRef: { base64: TINY_B64 } }] }));
    expect(res.status).toBe(400);
    expect(res.body.details.some((d: any) => d.field === 'stagePhotos[0].stage')).toBe(true);
  });

  it('rejects duplicate stages', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(
        validBody({
          stagePhotos: [
            { stage: 'crumb', imageRef: { base64: TINY_B64 } },
            { stage: 'crumb', imageRef: { base64: TINY_B64 } },
          ],
        }),
      );
    expect(res.status).toBe(400);
    expect(res.body.details.some((d: any) => /duplicate/.test(d.message))).toBe(true);
  });

  it('rejects a photo with no image reference', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(validBody({ stagePhotos: [{ stage: 'crumb', imageRef: {} }] }));
    expect(res.status).toBe(400);
    expect(res.body.details.some((d: any) => d.field === 'stagePhotos[0].imageRef')).toBe(true);
  });

  it('rejects a non-http url', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(validBody({ stagePhotos: [{ stage: 'crumb', imageRef: { url: 'ftp://x/y' } }] }));
    expect(res.status).toBe(400);
  });

  it('reports multiple field issues at once', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({ stagePhotos: [{ stage: 'nope', imageRef: {} }] });
    expect(res.status).toBe(400);
    expect(res.body.details.length).toBeGreaterThanOrEqual(2);
  });
});

describe('POST /v1/bake-analysis — rules engine (holistic hints)', () => {
  beforeEach(() => {
    process.env.BREAD_ANALYSIS_ENGINE = 'rules';
    resetConfig();
  });

  it('flags over-fermentation from a "holes too large" observation', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send(
        validBody({
          metadata: { observations: ['holes too large in the crumb'] },
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.engine.name).toBe('rules');
    const codes = res.body.result.hints.map((h: any) => h.code);
    expect(codes).toContain('open_crumb_overproof');
    const hint = res.body.result.hints.find((h: any) => h.code === 'open_crumb_overproof');
    expect(hint.likelyCause.toLowerCase()).toContain('fermentation');
    expect(hint.suggestedAdjustment.length).toBeGreaterThan(0);
  });

  it('flags over-fermentation from recipe signals alone (no observation)', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({
        recipe: {
          breadType: 'sourdough',
          leavening: { type: 'sourdough', amountPct: 30 },
          bulkFermentation: { durationMin: 420, temperatureC: 28 },
          saltPct: 2,
        },
        stagePhotos: [{ stage: 'crumb', imageRef: { url: 'https://example.com/c.jpg' } }],
      });

    expect(res.status).toBe(200);
    const codes = res.body.result.hints.map((h: any) => h.code);
    expect(codes).toContain('open_crumb_overproof');
  });

  it('flags low salt and orders higher-severity hints first', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({
        recipe: { saltPct: 0, leavening: { type: 'sourdough', amountPct: 20 } },
        stagePhotos: [{ stage: 'crumb', imageRef: { url: 'https://example.com/c.jpg' } }],
        metadata: { observations: ['the loaf baked up totally flat'] },
      });

    expect(res.status).toBe(200);
    const codes = res.body.result.hints.map((h: any) => h.code);
    expect(codes).toContain('low_salt');
    expect(codes).toContain('flat_loaf_overproof');
    // 'flat_loaf_overproof' is high severity → must come before 'low_salt'.
    expect(codes.indexOf('flat_loaf_overproof')).toBeLessThan(codes.indexOf('low_salt'));
  });

  it('warns when no crumb photo is provided', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({
        recipe: { saltPct: 2 },
        stagePhotos: [{ stage: 'shaped', imageRef: { url: 'https://example.com/s.jpg' } }],
      });

    expect(res.status).toBe(200);
    expect(res.body.result.warnings.some((w: string) => /crumb/i.test(w))).toBe(true);
  });

  it('does not fire hints on substring look-alikes (inflated/stored/condensed)', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({
        recipe: { hydrationPct: 70, leavening: { type: 'sourdough', amountPct: 18 }, saltPct: 2 },
        stagePhotos: [
          {
            stage: 'crumb',
            imageRef: { url: 'https://example.com/c.jpg' },
            caption: 'dough inflated nicely, I stored the starter, crumb a touch condensed but even',
          },
        ],
      });

    expect(res.status).toBe(200);
    // "inflated"→flat, "stored"→tore, "condensed"→dense must NOT match.
    expect(res.body.result.hints).toHaveLength(0);
  });

  it('returns no hints + a clean summary for an unremarkable bake', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .send({
        recipe: { hydrationPct: 70, leavening: { type: 'sourdough', amountPct: 18 }, saltPct: 2 },
        stagePhotos: [
          { stage: 'crumb', imageRef: { url: 'https://example.com/c.jpg' }, caption: 'nice and even' },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.result.hints).toHaveLength(0);
    expect(res.body.result.summary).toMatch(/no issues/i);
  });
});

describe('POST /v1/bake-analysis — optional app-key auth', () => {
  beforeEach(() => {
    process.env.BREAD_APP_KEYS = 'secret-key';
    resetConfig();
  });

  it('rejects requests with no key when auth is enabled', async () => {
    const res = await request(app).post('/v1/bake-analysis').send(validBody());
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('unauthorized');
  });

  it('accepts requests with a valid X-App-Key', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .set('X-App-Key', 'secret-key')
      .send(validBody());
    expect(res.status).toBe(200);
  });

  it('accepts a valid Authorization: AppKey header', async () => {
    const res = await request(app)
      .post('/v1/bake-analysis')
      .set('Authorization', 'AppKey secret-key')
      .send(validBody());
    expect(res.status).toBe(200);
  });
});

describe('POST /v1/bake-analysis — optional rate limiting', () => {
  beforeEach(() => {
    process.env.BREAD_RATE_LIMIT_ENABLED = 'true';
    process.env.BREAD_RATE_LIMIT_DEVICE_MAX = '2';
    process.env.BREAD_RATE_LIMIT_DEVICE_WINDOW_MS = '60000';
    resetConfig();
    resetRateLimit();
  });

  afterEach(() => {
    delete process.env.BREAD_RATE_LIMIT_DEVICE_MAX;
    delete process.env.BREAD_RATE_LIMIT_DEVICE_WINDOW_MS;
  });

  it('requires X-Device-Id when rate limiting is enabled', async () => {
    const res = await request(app).post('/v1/bake-analysis').send(validBody());
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/X-Device-Id/i);
  });

  it('enforces the per-device limit', async () => {
    const send = () =>
      request(app).post('/v1/bake-analysis').set('X-Device-Id', 'device-1').send(validBody());

    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });
});
