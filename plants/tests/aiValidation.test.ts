/**
 * Unit tests for the v3 AI request validators. These run before the quota gate
 * and before any provider call, so their job is to reject a malformed body
 * cheaply and with a message the client can act on.
 */
import {
  parseConditions,
  parseConstraints,
  parsePlacement,
  settingOf,
} from '../src/llm/validation';

const indoor = { setting: 'indoor', indoor: { humidity: { level: 'average' } } };
const outdoor = {
  setting: 'outdoor',
  outdoor: { climateZone: { system: 'USDA', zone: '7b' }, windExposure: 'windy' },
};

describe('parseConditions', () => {
  it('accepts an absent conditions object', () => {
    expect(parseConditions(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseConditions(null)).toEqual({ ok: true, value: undefined });
  });

  it('accepts a well-formed indoor payload, with or without a percent reading', () => {
    expect(parseConditions(indoor).ok).toBe(true);
    expect(
      parseConditions({ setting: 'indoor', indoor: { humidity: { level: 'humid', percent: 65 } } })
        .ok,
    ).toBe(true);
  });

  it('accepts a well-formed outdoor payload', () => {
    expect(parseConditions(outdoor).ok).toBe(true);
  });

  it('rejects a missing or unknown setting', () => {
    expect(parseConditions({}).ok).toBe(false);
    const res = parseConditions({ setting: 'greenhouse' });
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toContain('conditions.setting');
  });

  it('requires the branch matching the setting', () => {
    expect(parseConditions({ setting: 'indoor' }).ok).toBe(false);
    expect(parseConditions({ setting: 'outdoor' }).ok).toBe(false);
  });

  it('rejects the wrong branch for the setting', () => {
    const res = parseConditions({ ...indoor, outdoor: outdoor.outdoor });
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toContain('must be omitted');
  });

  it('rejects an out-of-range humidity percent', () => {
    const res = parseConditions({
      setting: 'indoor',
      indoor: { humidity: { level: 'dry', percent: 140 } },
    });
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toContain('percent');
  });

  it('rejects an unknown humidity level', () => {
    expect(
      parseConditions({ setting: 'indoor', indoor: { humidity: { level: 'damp' } } }).ok,
    ).toBe(false);
  });

  it('rejects a bad climate zone', () => {
    expect(
      parseConditions({
        setting: 'outdoor',
        outdoor: { climateZone: { system: 'MADEUP', zone: '7b' }, windExposure: 'normal' },
      }).ok,
    ).toBe(false);
    expect(
      parseConditions({
        setting: 'outdoor',
        outdoor: { climateZone: { system: 'USDA', zone: '' }, windExposure: 'normal' },
      }).ok,
    ).toBe(false);
    expect(
      parseConditions({
        setting: 'outdoor',
        outdoor: {
          climateZone: { system: 'USDA', zone: 'a-very-long-zone-name' },
          windExposure: 'normal',
        },
      }).ok,
    ).toBe(false);
  });

  it('rejects an unknown wind exposure', () => {
    expect(
      parseConditions({
        setting: 'outdoor',
        outdoor: { climateZone: { system: 'RHS', zone: 'H4' }, windExposure: 'breezy' },
      }).ok,
    ).toBe(false);
  });

  it('rejects a non-object', () => {
    expect(parseConditions('indoor').ok).toBe(false);
    expect(parseConditions([]).ok).toBe(false);
  });
});

describe('parsePlacement', () => {
  const indoorSpot = { indoor: { windowDistance: 'windowsill', directSunHours: 4 } };
  const outdoorSpot = { outdoor: { directSunHours: 6, sunDirection: 'SW' } };

  it('accepts an absent placement', () => {
    expect(parsePlacement(undefined).ok).toBe(true);
  });

  it('accepts each branch on its own', () => {
    expect(parsePlacement(indoorSpot, 'indoor').ok).toBe(true);
    expect(parsePlacement(outdoorSpot, 'outdoor').ok).toBe(true);
  });

  it('requires exactly one branch', () => {
    expect(parsePlacement({}).ok).toBe(false);
    expect(parsePlacement({ ...indoorSpot, ...outdoorSpot }).ok).toBe(false);
  });

  it('rejects a branch that contradicts the stated setting', () => {
    const res = parsePlacement(outdoorSpot, 'indoor');
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toContain('conflicts');
    expect(parsePlacement(indoorSpot, 'outdoor').ok).toBe(false);
  });

  it('requires the mandatory fields of each branch', () => {
    expect(parsePlacement({ indoor: { directSunHours: 4 } }, 'indoor').ok).toBe(false);
    expect(parsePlacement({ indoor: { windowDistance: 'windowsill' } }, 'indoor').ok).toBe(false);
    expect(parsePlacement({ outdoor: { directSunHours: 6 } }, 'outdoor').ok).toBe(false);
    expect(parsePlacement({ outdoor: { sunDirection: 'S' } }, 'outdoor').ok).toBe(false);
  });

  it('validates optional refinements', () => {
    expect(
      parsePlacement(
        { indoor: { windowDistance: 'within_1m', directSunHours: 2, windowDirection: 'NE' } },
        'indoor',
      ).ok,
    ).toBe(true);
    expect(
      parsePlacement(
        { indoor: { windowDistance: 'within_1m', directSunHours: 2, windowDirection: 'up' } },
        'indoor',
      ).ok,
    ).toBe(false);
    expect(
      parsePlacement(
        {
          outdoor: {
            directSunHours: 6,
            sunDirection: 'S',
            temperatureOffset: { direction: 'warmer', approxC: 2 },
          },
        },
        'outdoor',
      ).ok,
    ).toBe(true);
    expect(
      parsePlacement(
        { outdoor: { directSunHours: 6, sunDirection: 'S', temperatureOffset: { direction: 'up' } } },
        'outdoor',
      ).ok,
    ).toBe(false);
  });

  it('rejects impossible sun hours', () => {
    expect(parsePlacement({ outdoor: { directSunHours: 30, sunDirection: 'S' } }, 'outdoor').ok)
      .toBe(false);
    expect(parsePlacement({ outdoor: { directSunHours: -1, sunDirection: 'S' } }, 'outdoor').ok)
      .toBe(false);
  });
});

describe('parseConstraints', () => {
  it('accepts an absent or empty constraints object', () => {
    expect(parseConstraints(undefined).ok).toBe(true);
    expect(parseConstraints({}).ok).toBe(true);
  });

  it('accepts a fully populated constraints object', () => {
    expect(
      parseConstraints({
        maxHeightCm: 120,
        petSafeRequired: true,
        effort: 'low',
        purpose: ['flowering', 'fragrant'],
        mustSurviveWinterOutdoors: true,
        potOnly: false,
      }).ok,
    ).toBe(true);
  });

  it('rejects wrong types and unknown enum members', () => {
    expect(parseConstraints({ petSafeRequired: 'yes' }).ok).toBe(false);
    expect(parseConstraints({ maxHeightCm: 0 }).ok).toBe(false);
    expect(parseConstraints({ effort: 'extreme' }).ok).toBe(false);
    expect(parseConstraints({ purpose: 'flowering' }).ok).toBe(false);
    expect(parseConstraints({ purpose: ['teleporting'] }).ok).toBe(false);
  });
});

describe('settingOf', () => {
  it('prefers the explicit conditions setting', () => {
    expect(settingOf({ setting: 'indoor', indoor: { humidity: { level: 'dry' } } })).toBe('indoor');
  });

  it('infers the setting from the placement branch when conditions are absent', () => {
    expect(settingOf(undefined, { outdoor: { directSunHours: 5, sunDirection: 'S' } })).toBe(
      'outdoor',
    );
    expect(
      settingOf(undefined, { indoor: { windowDistance: 'windowsill', directSunHours: 5 } }),
    ).toBe('indoor');
  });

  it('returns undefined when neither is given', () => {
    expect(settingOf(undefined, undefined)).toBeUndefined();
  });
});
