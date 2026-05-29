import { normalizeValue } from '../src/services/taxonomyService';
import { coerceResult } from '../src/services/visionGateway';
import { parseRecognizeRequest } from '../src/models/recognition';
import { ApiError } from '../src/errors';

describe('normalizeValue', () => {
  it('lowercases, trims, and collapses whitespace', () => {
    expect(normalizeValue('  Books   And  Media ')).toBe('books and media');
  });

  it('strips surrounding punctuation', () => {
    expect(normalizeValue('BOOKS!')).toBe('books');
    expect(normalizeValue('"tools"')).toBe('tools');
  });

  it('maps near-duplicates to the same key', () => {
    const a = normalizeValue('Books');
    const b = normalizeValue('books ');
    const c = normalizeValue('  BOOKS  ');
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('returns empty for punctuation-only input', () => {
    expect(normalizeValue('!!!')).toBe('');
  });
});

describe('coerceResult', () => {
  it('clamps certainty to [0,1] and caps tags', () => {
    const r = coerceResult(
      {
        recognized: true,
        suggestedName: '  Hammer ',
        category: ' Tools ',
        tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
        certainty: 5,
      },
      5,
    );
    expect(r).not.toBeNull();
    expect(r!.certainty).toBe(1);
    expect(r!.suggestedName).toBe('Hammer');
    expect(r!.category).toBe('Tools');
    expect(r!.tags).toHaveLength(5);
  });

  it('dedupes tags case-insensitively', () => {
    const r = coerceResult(
      { recognized: true, tags: ['Red', 'red', 'RED', 'blue'], certainty: 0.5 },
      5,
    );
    expect(r!.tags).toEqual(['Red', 'blue']);
  });

  it('returns null for non-object input', () => {
    expect(coerceResult('nope', 5)).toBeNull();
    expect(coerceResult(null, 5)).toBeNull();
  });

  it('defaults missing certainty to 0 and recognized to false', () => {
    const r = coerceResult({}, 5);
    expect(r!.certainty).toBe(0);
    expect(r!.recognized).toBe(false);
    expect(r!.tags).toEqual([]);
  });
});

describe('parseRecognizeRequest', () => {
  const onePxPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('accepts a bare base64 string', () => {
    const { buffer } = parseRecognizeRequest({ image: onePxPngBase64 }, 1024 * 1024);
    expect(buffer.length).toBeGreaterThan(0);
  });

  it('accepts a data-URI and extracts mime', () => {
    const { buffer, mimeType } = parseRecognizeRequest(
      { image: `data:image/png;base64,${onePxPngBase64}` },
      1024 * 1024,
    );
    expect(buffer.length).toBeGreaterThan(0);
    expect(mimeType).toBe('image/png');
  });

  it('rejects missing image', () => {
    expect(() => parseRecognizeRequest({}, 1024)).toThrow(ApiError);
  });

  it('rejects oversize payloads', () => {
    expect(() => parseRecognizeRequest({ image: onePxPngBase64 }, 4)).toThrow(/exceeds/);
  });
});
