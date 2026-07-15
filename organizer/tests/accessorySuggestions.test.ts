process.env.NODE_ENV = 'test';

import {
  buildAmazonSearchUrl,
  buildLabel,
  buildNormalizedSummary,
  fingerprintHash,
  fingerprintString,
  parseAccessorySuggestionsRequest,
} from '../src/models/accessorySuggestions';
import { coerceSuggestions } from '../src/services/suggestionGateway';
import { filterSuggestions } from '../src/services/accessorySuggestionService';
import { ApiError } from '../src/errors';

describe('parseAccessorySuggestionsRequest', () => {
  it('requires itemName', () => {
    expect(() => parseAccessorySuggestionsRequest({})).toThrow(ApiError);
    expect(() => parseAccessorySuggestionsRequest({ itemName: '   ' })).toThrow(ApiError);
  });

  it('accepts a minimal valid request', () => {
    const r = parseAccessorySuggestionsRequest({ itemName: 'battery operated dewalt drill' });
    expect(r.itemName).toBe('battery operated dewalt drill');
    expect(r.brand).toBeUndefined();
    expect(r.tags).toBeUndefined();
  });

  it('normalizes optional fields and trims/skips empty tags', () => {
    const r = parseAccessorySuggestionsRequest({
      itemName: 'drill',
      brand: ' DeWalt ',
      category: 'drill',
      tags: ['battery', '  ', 'tool'],
    });
    expect(r.brand).toBe('DeWalt');
    expect(r.category).toBe('drill');
    expect(r.tags).toEqual(['battery', 'tool']);
  });

  it('rejects non-object bodies and bad field types', () => {
    expect(() => parseAccessorySuggestionsRequest([])).toThrow(ApiError);
    expect(() => parseAccessorySuggestionsRequest({ itemName: 'x', brand: 5 })).toThrow(ApiError);
    expect(() => parseAccessorySuggestionsRequest({ itemName: 'x', tags: 'no' })).toThrow(ApiError);
    expect(() =>
      parseAccessorySuggestionsRequest({ itemName: 'x', tags: [1, 2] }),
    ).toThrow(ApiError);
  });
});

describe('fingerprint', () => {
  it('is stable regardless of tag order, casing, and surrounding whitespace', () => {
    const a = buildNormalizedSummary({ itemName: 'DeWalt Drill', tags: ['Battery', 'Tool'] });
    const b = buildNormalizedSummary({ itemName: ' dewalt drill ', tags: ['tool', 'battery'] });
    expect(fingerprintString(a)).toBe(fingerprintString(b));
    expect(fingerprintHash(a)).toBe(fingerprintHash(b));
  });

  it('changes when a meaningful field changes', () => {
    const a = buildNormalizedSummary({ itemName: 'drill', brand: 'DeWalt' });
    const b = buildNormalizedSummary({ itemName: 'drill', brand: 'Makita' });
    expect(fingerprintHash(a)).not.toBe(fingerprintHash(b));
  });
});

describe('label + URL generation', () => {
  it('builds the "Need {query}?" label preserving casing', () => {
    expect(buildLabel('dewalt battery')).toBe('Need dewalt battery?');
  });

  it('builds a plain US Amazon search URL when no affiliate tag is set', () => {
    expect(buildAmazonSearchUrl('dewalt battery', 'https://www.amazon.com/s', '')).toBe(
      'https://www.amazon.com/s?k=dewalt+battery',
    );
    expect(buildAmazonSearchUrl('screws', 'https://www.amazon.com/s', '')).toBe(
      'https://www.amazon.com/s?k=screws',
    );
  });

  it('appends the affiliate tag only when configured', () => {
    expect(buildAmazonSearchUrl('screws', 'https://www.amazon.com/s', 'myorg-20')).toBe(
      'https://www.amazon.com/s?k=screws&tag=myorg-20',
    );
  });
});

describe('coerceSuggestions', () => {
  it('extracts well-formed suggestions and defaults kind', () => {
    const out = coerceSuggestions({
      suggestions: [
        { query: ' dewalt battery ', kind: 'accessory', reason: 'spare power' },
        { query: 'screws' },
      ],
    });
    expect(out).toEqual([
      { query: 'dewalt battery', kind: 'accessory', reason: 'spare power' },
      { query: 'screws', kind: 'accessory', reason: '' },
    ]);
  });

  it('drops entries without a usable query and returns null on bad shape', () => {
    expect(coerceSuggestions({ suggestions: [{ kind: 'x' }, { query: '' }] })).toEqual([]);
    expect(coerceSuggestions({ nope: true })).toBeNull();
    expect(coerceSuggestions('x')).toBeNull();
  });
});

describe('filterSuggestions', () => {
  it('dedupes on the normalized query and caps at max', () => {
    const { accepted, dropped } = filterSuggestions(
      [
        { query: 'screws', kind: 'consumable', reason: '' },
        { query: 'Screws', kind: 'consumable', reason: '' }, // dup
        { query: 'dewalt battery', kind: 'accessory', reason: '' },
        { query: 'drill bits', kind: 'accessory', reason: '' }, // beyond cap of 3? no, exactly 3
      ],
      3,
    );
    expect(accepted.map((s) => s.query)).toEqual(['screws', 'dewalt battery', 'drill bits']);
    expect(dropped).toBe(1);
  });

  it('drops empty / punctuation-only / over-long queries', () => {
    const { accepted, dropped } = filterSuggestions(
      [
        { query: '   ', kind: 'x', reason: '' },
        { query: '!!!', kind: 'x', reason: '' },
        { query: 'a'.repeat(80), kind: 'x', reason: '' },
        { query: 'screws', kind: 'consumable', reason: '' },
      ],
      3,
    );
    expect(accepted.map((s) => s.query)).toEqual(['screws']);
    expect(dropped).toBe(3);
  });
});
