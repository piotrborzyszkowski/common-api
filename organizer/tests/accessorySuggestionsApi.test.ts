/**
 * Endpoint tests for POST /v1/organizer/accessory-suggestions.
 *
 * Unlike the recognition suite (which talks to a real DynamoDB Local), this
 * suite mocks the DynamoDB document client with a tiny in-memory fake so the
 * cache hit/miss/refresh behavior is verifiable with no external infra. The
 * vision/suggestion model is the deterministic 'mock' provider (test default).
 */
process.env.NODE_ENV = 'test';
process.env.ORGANIZER_SUGGESTIONS_PROVIDER = 'mock';
process.env.ORGANIZER_APP_KEYS = 'test-app-key';
process.env.ORGANIZER_RATE_LIMIT_IP_MAX = '500';
process.env.ORGANIZER_RATE_LIMIT_DEVICE_MAX = '500';

// In-memory stand-in for the DynamoDB document client. The factory is fully
// self-contained (jest hoists it above imports), and exposes __store so tests
// can seed/reset/inspect cache state.
jest.mock('../src/config/dynamodb', () => {
  const store = new Map<string, Record<string, unknown>>();
  const key = (k: Record<string, unknown>) => JSON.stringify(k);
  return {
    __store: store,
    TAXONOMY_TABLE: 'organizer_taxonomy_test',
    SUGGESTIONS_TABLE: 'organizer_accessory_suggestions_test',
    dynamoDb: {
      send: async (cmd: { constructor: { name: string }; input: any }) => {
        const name = cmd.constructor.name;
        const input = cmd.input;
        if (name === 'GetCommand') return { Item: store.get(key(input.Key)) };
        if (name === 'PutCommand') {
          store.set(key({ PK: input.Item.PK }), input.Item);
          return {};
        }
        if (name === 'UpdateCommand') {
          const existing = store.get(key(input.Key));
          if (existing) existing.lastUsedAt = new Date().toISOString();
          return {};
        }
        return {};
      },
    },
  };
});

import request from 'supertest';
import app from '../src/app';
import { resetKeyCache } from '../src/services/appKeyStore';
import { resetRateLimit } from '../src/middleware/rateLimit';
import { resetConfig } from '../src/config';
import { resetFeatureFlags, setFlagForTest } from '../src/services/featureFlags';
import { resetSuggestionGateway, setMockSuggestions } from '../src/services/suggestionGateway';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ddbMock = require('../src/config/dynamodb') as { __store: Map<string, any> };

const APP_KEY = 'test-app-key';
const DEVICE_ID = 'test-device-uuid-1';

function post(body: unknown) {
  return request(app)
    .post('/v1/organizer/accessory-suggestions')
    .set('X-App-Key', APP_KEY)
    .set('X-Device-Id', DEVICE_ID)
    .send(body as object);
}

beforeEach(() => {
  resetKeyCache();
  resetRateLimit();
  resetConfig();
  resetFeatureFlags();
  resetSuggestionGateway();
  ddbMock.__store.clear();
});

describe('feature flag gating', () => {
  it('returns a typed feature-disabled response (403) when the flag is off', async () => {
    const res = await post({ itemName: 'dewalt drill' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('feature_disabled');
  });

  it('does not run generation when disabled (no cache write)', async () => {
    await post({ itemName: 'dewalt drill' });
    expect(ddbMock.__store.size).toBe(0);
  });
});

describe('auth', () => {
  it('rejects requests without an app key', async () => {
    setFlagForTest('OrganizerAccessorySuggestionsEnabled', true);
    const res = await request(app)
      .post('/v1/organizer/accessory-suggestions')
      .set('X-Device-Id', DEVICE_ID)
      .send({ itemName: 'drill' });
    expect(res.status).toBe(401);
  });
});

describe('when enabled', () => {
  beforeEach(() => {
    setFlagForTest('OrganizerAccessorySuggestionsEnabled', true);
  });

  it('validates the request body', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request');
  });

  it('returns up to 3 {label,url} items with plain Amazon URLs', async () => {
    setMockSuggestions([
      [
        { query: 'dewalt battery', kind: 'accessory', reason: 'spare power' },
        { query: 'screws', kind: 'consumable', reason: 'used with drill' },
      ],
    ]);

    const res = await post({ itemName: 'battery operated dewalt drill', brand: 'DeWalt' });
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { label: 'Need dewalt battery?', url: 'https://www.amazon.com/s?k=dewalt+battery' },
      { label: 'Need screws?', url: 'https://www.amazon.com/s?k=screws' },
    ]);
    expect(res.body.items.length).toBeLessThanOrEqual(3);
  });

  it('caps the response at the configured max (3)', async () => {
    setMockSuggestions([
      [
        { query: 'a', kind: 'accessory', reason: '' },
        { query: 'b', kind: 'accessory', reason: '' },
        { query: 'c', kind: 'accessory', reason: '' },
        { query: 'd', kind: 'accessory', reason: '' },
      ],
    ]);
    const res = await post({ itemName: 'thing' });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(3);
  });

  it('caches the result and reuses it on a matching request (one LLM call)', async () => {
    // Only one scripted output; a second LLM call would fall back to the derived
    // mock set, changing the response. A stable response proves the cache hit.
    setMockSuggestions([[{ query: 'screws', kind: 'consumable', reason: 'x' }]]);

    const first = await post({ itemName: 'drill', tags: ['battery', 'tool'] });
    expect(first.status).toBe(200);
    expect(first.body.items).toEqual([
      { label: 'Need screws?', url: 'https://www.amazon.com/s?k=screws' },
    ]);
    expect(ddbMock.__store.size).toBe(1);

    // Same item, tags reordered → same fingerprint → served from cache.
    const second = await post({ itemName: 'drill', tags: ['tool', 'battery'] });
    expect(second.status).toBe(200);
    expect(second.body.items).toEqual(first.body.items);
    expect(ddbMock.__store.size).toBe(1);
  });

  it('does not cache an empty/failed generation (no 30-day poison)', async () => {
    // First call yields nothing usable → must not be cached; second call should
    // therefore hit the LLM again rather than serving a cached empty set.
    setMockSuggestions([[], [{ query: 'screws', kind: 'consumable', reason: '' }]]);

    const first = await post({ itemName: 'mystery object' });
    expect(first.status).toBe(200);
    expect(first.body.items).toEqual([]);
    expect(ddbMock.__store.size).toBe(0);

    const second = await post({ itemName: 'mystery object' });
    expect(second.body.items).toEqual([
      { label: 'Need screws?', url: 'https://www.amazon.com/s?k=screws' },
    ]);
    expect(ddbMock.__store.size).toBe(1);
  });

  it('regenerates when the cached entry has expired (TTL)', async () => {
    setMockSuggestions([
      [{ query: 'old', kind: 'accessory', reason: '' }],
      [{ query: 'new', kind: 'accessory', reason: '' }],
    ]);

    const first = await post({ itemName: 'lamp' });
    expect(first.body.items[0].label).toBe('Need old?');

    // Force the single stored entry to be expired.
    for (const v of ddbMock.__store.values()) {
      v.expiresAt = Math.floor(Date.now() / 1000) - 10;
    }

    const second = await post({ itemName: 'lamp' });
    expect(second.body.items[0].label).toBe('Need new?');
  });

  it('appends an affiliate tag when configured', async () => {
    process.env.ORGANIZER_SUGGESTIONS_AMAZON_AFFILIATE_TAG = 'myorg-20';
    resetConfig();
    setMockSuggestions([[{ query: 'screws', kind: 'consumable', reason: '' }]]);

    const res = await post({ itemName: 'drill' });
    expect(res.body.items[0].url).toBe('https://www.amazon.com/s?k=screws&tag=myorg-20');
    delete process.env.ORGANIZER_SUGGESTIONS_AMAZON_AFFILIATE_TAG;
  });
});
