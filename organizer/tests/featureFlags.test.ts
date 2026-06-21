process.env.NODE_ENV = 'test';

import {
  FLAG_DEFAULTS,
  getFlag,
  getResolvedFlags,
  parseFlagConfig,
  resetFeatureFlags,
  setFlagForTest,
} from '../src/services/featureFlags';

beforeEach(() => {
  resetFeatureFlags();
});

describe('feature flag defaults', () => {
  it('falls back to safe in-code defaults when no remote config is applied', () => {
    expect(getFlag('OrganizerRecognitionHighResRetryEnabled')).toBe(false);
    const resolved = getResolvedFlags();
    expect(resolved.usedDefaults).toBe(true);
    expect(resolved.version).toBeNull();
    expect(resolved.flags).toEqual(FLAG_DEFAULTS);
  });

  it('defaults OrganizerAccessorySuggestionsEnabled to false', () => {
    expect(getFlag('OrganizerAccessorySuggestionsEnabled')).toBe(false);
    expect(FLAG_DEFAULTS.OrganizerAccessorySuggestionsEnabled).toBe(false);
  });

  it('setFlagForTest overrides a flag without touching S3', () => {
    setFlagForTest('OrganizerRecognitionHighResRetryEnabled', true);
    expect(getFlag('OrganizerRecognitionHighResRetryEnabled')).toBe(true);
    expect(getResolvedFlags().usedDefaults).toBe(false);
  });
});

describe('parseFlagConfig (defensive)', () => {
  it('reads a well-formed versioned config', () => {
    const { version, flags } = parseFlagConfig(
      JSON.stringify({ version: 3, flags: { OrganizerRecognitionHighResRetryEnabled: true } }),
    );
    expect(version).toBe(3);
    expect(flags.OrganizerRecognitionHighResRetryEnabled).toBe(true);
  });

  it('ignores unknown fields and keeps defaults for absent flags', () => {
    const { version, flags } = parseFlagConfig(
      JSON.stringify({ flags: { SomeFutureFlag: true }, extra: 'ignored' }),
    );
    expect(version).toBeNull();
    expect(flags.OrganizerRecognitionHighResRetryEnabled).toBe(false);
    expect(flags.OrganizerAccessorySuggestionsEnabled).toBe(false);
  });

  it('reads multiple known flags from one config', () => {
    const { flags } = parseFlagConfig(
      JSON.stringify({
        version: 2,
        flags: {
          OrganizerRecognitionHighResRetryEnabled: false,
          OrganizerAccessorySuggestionsEnabled: true,
        },
      }),
    );
    expect(flags.OrganizerAccessorySuggestionsEnabled).toBe(true);
    expect(flags.OrganizerRecognitionHighResRetryEnabled).toBe(false);
  });

  it('rejects non-boolean flag values, falling back to the default', () => {
    const { flags } = parseFlagConfig(
      JSON.stringify({ version: 1, flags: { OrganizerRecognitionHighResRetryEnabled: 'yes' } }),
    );
    expect(flags.OrganizerRecognitionHighResRetryEnabled).toBe(false);
  });

  it('throws on a non-object root (caller keeps previous snapshot)', () => {
    expect(() => parseFlagConfig('[]')).toThrow();
    expect(() => parseFlagConfig('"nope"')).toThrow();
  });
});
