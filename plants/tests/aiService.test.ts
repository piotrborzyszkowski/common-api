/**
 * Unit tests for the AI service post-processing helpers — the pieces that
 * protect the client from model output it must never trust: cadence clamping,
 * score normalization, and the v3 care-block repair (conditional branches,
 * range clamping, hard-constraint filtering).
 *
 * Pure functions; no network, no DynamoDB.
 */
import {
  clampCarePlanReminder,
  normalizeCandidatesV3,
  normalizeCare,
  normalizeCarePlan,
} from '../src/services/aiService';
import { CarePlanReminder } from '../src/llm/types';

function reminder(overrides: Partial<CarePlanReminder>): CarePlanReminder {
  return {
    category: 'watering',
    short_name: 'Water',
    description: 'Water the plant.',
    pattern_type: 'EVERY_N_WEEKS',
    every_n_weeks: 1,
    times_per_week: null,
    start_month_day: '01-01',
    end_month_day: '12-31',
    time_of_day: '09:00',
    ...overrides,
  };
}

/** A raw (pre-normalization) care block as the model would emit it. */
function rawCare(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    toxicity: { toxicToCats: false, toxicToDogs: false, toxicToHumans: false, notes: null },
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
    ...overrides,
  };
}

/** A raw candidate carrying the legacy prose fields plus a v3 care block. */
function rawCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Test',
    species: 'Testus plantus',
    matchScore: 50,
    notes: '',
    watering: '',
    light: '',
    otherCare: '',
    difficulty: 'Easy',
    heightRange: '',
    soilType: '',
    phMin: 6,
    phMax: 7,
    phDescriptor: 'neutral',
    care: rawCare(),
    disambiguation: null,
    ...overrides,
  };
}

describe('clampCarePlanReminder (CRITICAL cadence rule)', () => {
  it('clamps every_n_weeks = 0 up to 1 (would freeze the client app)', () => {
    const out = clampCarePlanReminder(reminder({ every_n_weeks: 0 }));
    expect(out.every_n_weeks).toBe(1);
    expect(out.times_per_week).toBeNull();
  });

  it('floors fractional every_n_weeks and keeps >= 1', () => {
    expect(clampCarePlanReminder(reminder({ every_n_weeks: 2.9 })).every_n_weeks).toBe(2);
    expect(clampCarePlanReminder(reminder({ every_n_weeks: 0.4 })).every_n_weeks).toBe(1);
    expect(clampCarePlanReminder(reminder({ every_n_weeks: -3 })).every_n_weeks).toBe(1);
  });

  it('defaults a null/missing cadence for the chosen pattern to 1', () => {
    const out = clampCarePlanReminder(reminder({ every_n_weeks: null }));
    expect(out.every_n_weeks).toBe(1);
  });

  it('clamps times_per_week into 1-7', () => {
    const base = { pattern_type: 'TIMES_PER_WEEK' as const, every_n_weeks: null };
    expect(
      clampCarePlanReminder(reminder({ ...base, times_per_week: 9 })).times_per_week,
    ).toBe(7);
    expect(
      clampCarePlanReminder(reminder({ ...base, times_per_week: 0 })).times_per_week,
    ).toBe(1);
    expect(
      clampCarePlanReminder(reminder({ ...base, times_per_week: 3 })).times_per_week,
    ).toBe(3);
  });

  it('nulls out the field not used by the chosen pattern_type', () => {
    const weekly = clampCarePlanReminder(
      reminder({ pattern_type: 'EVERY_N_WEEKS', every_n_weeks: 2, times_per_week: 3 }),
    );
    expect(weekly.every_n_weeks).toBe(2);
    expect(weekly.times_per_week).toBeNull();

    const perWeek = clampCarePlanReminder(
      reminder({ pattern_type: 'TIMES_PER_WEEK', every_n_weeks: 2, times_per_week: 3 }),
    );
    expect(perWeek.times_per_week).toBe(3);
    expect(perWeek.every_n_weeks).toBeNull();
  });

  it('falls back to 09:00 for a malformed time_of_day', () => {
    expect(clampCarePlanReminder(reminder({ time_of_day: 'morning' })).time_of_day).toBe('09:00');
    expect(clampCarePlanReminder(reminder({ time_of_day: '' })).time_of_day).toBe('09:00');
    expect(clampCarePlanReminder(reminder({ time_of_day: '18:30' })).time_of_day).toBe('18:30');
  });
});

describe('normalizeCandidatesV3', () => {
  it('stamps schemaVersion 3 server-side', () => {
    expect(normalizeCandidatesV3({ candidates: [] }).schemaVersion).toBe(3);
  });

  it('sorts candidates by matchScore descending', () => {
    const out = normalizeCandidatesV3({
      candidates: [
        rawCandidate({ name: 'low', matchScore: 10 }),
        rawCandidate({ name: 'high', matchScore: 90 }),
        rawCandidate({ name: 'mid', matchScore: 55 }),
      ],
    });
    expect(out.candidates.map((c) => c.name)).toEqual(['high', 'mid', 'low']);
  });

  it('clamps matchScore into 0-100 integers', () => {
    const out = normalizeCandidatesV3({
      candidates: [
        rawCandidate({ matchScore: 140 }),
        rawCandidate({ matchScore: -5 }),
        rawCandidate({ matchScore: 66.6 }),
      ],
    });
    expect(out.candidates.map((c) => c.matchScore)).toEqual([100, 67, 0]);
  });

  it('tolerates a missing or non-array candidates field', () => {
    expect(normalizeCandidatesV3({}).candidates).toEqual([]);
    expect(normalizeCandidatesV3({ candidates: 'nope' }).candidates).toEqual([]);
    expect(normalizeCandidatesV3(null).candidates).toEqual([]);
  });

  it('keeps disambiguation only when the caller allows it (identify)', () => {
    const body = { candidates: [rawCandidate({ disambiguation: 'Photograph the leaf underside.' })] };
    expect(normalizeCandidatesV3(body, { allowDisambiguation: true }).candidates[0].disambiguation)
      .toBe('Photograph the leaf underside.');
    // Suggest has nothing to disambiguate — the field is forced to null.
    expect(normalizeCandidatesV3(body).candidates[0].disambiguation).toBeNull();
  });
});

describe('normalizeCare — conditional blocks vs. setting', () => {
  it('nulls winter and container indoors even when the model filled them', () => {
    const care = normalizeCare(rawCare(), 'indoor');
    expect(care).not.toBeNull();
    expect(care!.winter).toBeNull();
    expect(care!.container).toBeNull();
  });

  it('nulls winter and container when no setting was stated', () => {
    const care = normalizeCare(rawCare(), undefined);
    expect(care!.winter).toBeNull();
    expect(care!.container).toBeNull();
  });

  it('keeps winter and container outdoors', () => {
    const care = normalizeCare(rawCare(), 'outdoor');
    expect(care!.winter).not.toBeNull();
    expect(care!.container).not.toBeNull();
  });

  it('nulls the humidity boost outdoors but keeps it indoors', () => {
    expect(normalizeCare(rawCare(), 'outdoor')!.humidity.boost).toBeNull();
    expect(normalizeCare(rawCare(), 'indoor')!.humidity.boost).toBe('none');
  });

  it('returns null for the whole block when a sub-block is missing', () => {
    const partial = rawCare();
    delete partial.soil;
    expect(normalizeCare(partial, 'indoor')).toBeNull();
    expect(normalizeCare(undefined, 'indoor')).toBeNull();
    expect(normalizeCare('not an object', 'indoor')).toBeNull();
  });
});

describe('normalizeCare — watering cadence clamping', () => {
  function watering(overrides: Record<string, unknown>) {
    return normalizeCare(
      rawCare({ watering: { ...(rawCare().watering as object), ...overrides } }),
      'indoor',
    )!.watering;
  }

  it('clamps everyNDays into 1-60 (0 would freeze the client)', () => {
    expect(watering({ everyNDays: 0 }).everyNDays).toBe(1);
    expect(watering({ everyNDays: 900 }).everyNDays).toBe(60);
    expect(watering({ everyNDays: -4 }).everyNDays).toBe(1);
  });

  it('clamps timesPerWeek into 1-7 and nulls the unused field', () => {
    const w = watering({ patternType: 'TIMES_PER_WEEK', timesPerWeek: 9, everyNDays: 5 });
    expect(w.timesPerWeek).toBe(7);
    expect(w.everyNDays).toBeNull();
  });

  it('nulls timesPerWeek for an EVERY_N_DAYS pattern', () => {
    const w = watering({ patternType: 'EVERY_N_DAYS', everyNDays: 10, timesPerWeek: 3 });
    expect(w.everyNDays).toBe(10);
    expect(w.timesPerWeek).toBeNull();
  });

  it('defaults a null cadence for the chosen pattern', () => {
    expect(watering({ everyNDays: null }).everyNDays).toBe(7);
    expect(watering({ patternType: 'TIMES_PER_WEEK', timesPerWeek: null }).timesPerWeek).toBe(1);
  });

  it('clamps winterFactor into 0-4', () => {
    expect(watering({ winterFactor: -1 }).winterFactor).toBe(0);
    expect(watering({ winterFactor: 99 }).winterFactor).toBe(4);
    expect(watering({ winterFactor: 1.5 }).winterFactor).toBe(1.5);
  });
});

describe('normalizeCare — winter decision tree repair', () => {
  function winter(overrides: Record<string, unknown>) {
    return normalizeCare(
      rawCare({ winter: { ...(rawCare().winter as object), ...overrides } }),
      'outdoor',
    )!.winter;
  }

  it('nulls the overwintering branch when the plant survives outdoors', () => {
    const w = winter({
      survivesWinterOutdoors: true,
      needsCover: true,
      coverMethod: 'mulch',
      canOverwinterIndoors: true, // wrong branch — must be dropped
      overwintering: { minTempC: 5, maxTempC: 10, light: 'dark_ok', notes: 'x' },
    });
    expect(w!.needsCover).toBe(true);
    expect(w!.coverMethod).toBe('mulch');
    expect(w!.canOverwinterIndoors).toBeNull();
    expect(w!.overwintering).toBeNull();
  });

  it('nulls the cover branch when the plant does not survive outdoors', () => {
    const w = winter({
      survivesWinterOutdoors: false,
      needsCover: true, // wrong branch — must be dropped
      coverMethod: 'fleece_wrap',
      canOverwinterIndoors: true,
      overwintering: { minTempC: 5, maxTempC: 12, light: 'dark_ok', notes: 'Keep dry.' },
    });
    expect(w!.needsCover).toBeNull();
    expect(w!.coverMethod).toBeNull();
    expect(w!.canOverwinterIndoors).toBe(true);
    expect(w!.overwintering).toEqual({
      minTempC: 5,
      maxTempC: 12,
      light: 'dark_ok',
      notes: 'Keep dry.',
    });
  });

  it('drops overwintering details when the plant cannot be stored indoors', () => {
    const w = winter({
      survivesWinterOutdoors: false,
      canOverwinterIndoors: false,
      overwintering: { minTempC: 5, maxTempC: 12, light: 'bright', notes: 'x' },
    });
    expect(w!.overwintering).toBeNull();
  });

  it('forces needsCover when hardiness is borderline', () => {
    const w = winter({ survivesWinterOutdoors: true, needsCover: false, borderline: true });
    expect(w!.needsCover).toBe(true);
  });

  it('returns null (unknown) rather than guessing an unreadable verdict', () => {
    expect(winter({ survivesWinterOutdoors: 'maybe' })).toBeNull();
  });

  it('clamps an inverted overwintering temperature window', () => {
    const w = winter({
      survivesWinterOutdoors: false,
      canOverwinterIndoors: true,
      overwintering: { minTempC: 15, maxTempC: 2, light: 'bright', notes: '' },
    });
    expect(w!.overwintering!.maxTempC).toBeGreaterThanOrEqual(w!.overwintering!.minTempC);
  });
});

describe('normalizeCare — container repair', () => {
  function container(overrides: Record<string, unknown>) {
    return normalizeCare(
      rawCare({ container: { ...(rawCare().container as object), ...overrides } }),
      'outdoor',
    )!.container;
  }

  it('drops pot details when the plant is not pot-suitable', () => {
    const c = container({
      potSuitable: false,
      minPot: { diameterCm: 40, depthCm: 40, volumeL: 50 },
      frostProofPotNeeded: true,
    });
    expect(c!.minPot).toBeNull();
    expect(c!.frostProofPotNeeded).toBeNull();
  });

  it('clamps pot dimensions into a sane range', () => {
    const c = container({ potSuitable: true, minPot: { diameterCm: 0, depthCm: 9999, volumeL: -2 } });
    expect(c!.minPot!.diameterCm).toBe(5);
    expect(c!.minPot!.depthCm).toBe(200);
    expect(c!.minPot!.volumeL).toBeNull();
  });

  it('returns null (unknown) when potSuitable is not a boolean', () => {
    expect(container({ potSuitable: 'yes' })).toBeNull();
  });
});

describe('normalizeCare — value hygiene', () => {
  it('clears toxicity notes on a non-toxic plant', () => {
    const care = normalizeCare(
      rawCare({
        toxicity: {
          toxicToCats: false,
          toxicToDogs: false,
          toxicToHumans: false,
          notes: 'Dangling warning that must not reach the UI.',
        },
      }),
      'indoor',
    );
    expect(care!.toxicity.notes).toBeNull();
  });

  it('keeps toxicity notes when any flag is set', () => {
    const care = normalizeCare(
      rawCare({
        toxicity: { toxicToCats: true, toxicToDogs: false, toxicToHumans: false, notes: 'Oxalates.' },
      }),
      'indoor',
    );
    expect(care!.toxicity.notes).toBe('Oxalates.');
  });

  it('keeps the survival floor at or below the ideal minimum', () => {
    const care = normalizeCare(
      rawCare({ temperature: { idealMinC: 10, idealMaxC: 25, survivalMinC: 18 } }),
      'indoor',
    );
    expect(care!.temperature.survivalMinC).toBeLessThanOrEqual(care!.temperature.idealMinC);
  });

  it('swaps inverted ideal temperatures and pH bounds', () => {
    const care = normalizeCare(
      rawCare({
        temperature: { idealMinC: 30, idealMaxC: 12, survivalMinC: 0 },
        soil: { ...(rawCare().soil as object), phMin: 8, phMax: 5 },
      }),
      'indoor',
    );
    expect(care!.temperature.idealMinC).toBe(12);
    expect(care!.temperature.idealMaxC).toBe(30);
    expect(care!.soil.phMin).toBe(5);
    expect(care!.soil.phMax).toBe(8);
  });

  it('drops unknown soil media and de-duplicates the rest', () => {
    const care = normalizeCare(
      rawCare({ soil: { ...(rawCare().soil as object), types: ['loam', 'moon_dust', 'loam'] } }),
      'indoor',
    );
    expect(care!.soil.types).toEqual(['loam']);
  });

  it('widens a sun maximum that sits below the minimum', () => {
    const care = normalizeCare(
      rawCare({ sun: { ...(rawCare().sun as object), minDirectHours: 6, maxDirectHours: 2 } }),
      'indoor',
    );
    expect(care!.sun.maxDirectHours).toBeGreaterThanOrEqual(care!.sun.minDirectHours);
  });
});

describe('normalizeCandidatesV3 — hard constraint filtering', () => {
  const toxic = rawCandidate({
    name: 'Toxic',
    care: rawCare({
      toxicity: { toxicToCats: true, toxicToDogs: false, toxicToHumans: false, notes: 'x' },
    }),
  });
  const safe = rawCandidate({ name: 'Safe' });

  it('drops pet-unsafe candidates when pet safety is required', () => {
    const out = normalizeCandidatesV3(
      { candidates: [toxic, safe] },
      { setting: 'outdoor', constraints: { petSafeRequired: true } },
    );
    expect(out.candidates.map((c) => c.name)).toEqual(['Safe']);
  });

  it('keeps pet-unsafe candidates when pet safety was not required', () => {
    const out = normalizeCandidatesV3({ candidates: [toxic, safe] }, { setting: 'outdoor' });
    expect(out.candidates).toHaveLength(2);
  });

  it('drops candidates that cannot live in a pot when potOnly is set', () => {
    const noPot = rawCandidate({
      name: 'Ground only',
      care: rawCare({ container: { potSuitable: false, minPot: null, frostProofPotNeeded: null, notes: null } }),
    });
    const out = normalizeCandidatesV3(
      { candidates: [noPot, safe] },
      { setting: 'outdoor', constraints: { potOnly: true } },
    );
    expect(out.candidates.map((c) => c.name)).toEqual(['Safe']);
  });

  it('drops tender candidates when winter survival is required', () => {
    const tender = rawCandidate({
      name: 'Tender',
      care: rawCare({
        winter: {
          survivesWinterOutdoors: false,
          hardyToZone: '10a',
          needsCover: null,
          coverMethod: null,
          canOverwinterIndoors: true,
          overwintering: { minTempC: 8, maxTempC: 15, light: 'bright', notes: '' },
          borderline: false,
        },
      }),
    });
    const out = normalizeCandidatesV3(
      { candidates: [tender, safe] },
      { setting: 'outdoor', constraints: { mustSurviveWinterOutdoors: true } },
    );
    expect(out.candidates.map((c) => c.name)).toEqual(['Safe']);
  });

  it('never drops a candidate on an unknown (null) care block — absence is not proof', () => {
    const unknown = rawCandidate({ name: 'Unknown care', care: null });
    const out = normalizeCandidatesV3(
      { candidates: [unknown] },
      { setting: 'outdoor', constraints: { petSafeRequired: true, potOnly: true } },
    );
    expect(out.candidates.map((c) => c.name)).toEqual(['Unknown care']);
  });

  it('indoor constraints cannot drop on winter/container, which are null indoors', () => {
    const out = normalizeCandidatesV3(
      { candidates: [safe] },
      { setting: 'indoor', constraints: { potOnly: true, mustSurviveWinterOutdoors: true } },
    );
    expect(out.candidates).toHaveLength(1);
  });
});

describe('normalizeCarePlan', () => {
  it('clamps every reminder and preserves the summary', () => {
    const out = normalizeCarePlan({
      plan_summary: 'A plan.',
      reminders: [
        reminder({ every_n_weeks: 0 }),
        reminder({ pattern_type: 'TIMES_PER_WEEK', times_per_week: 9, every_n_weeks: null }),
      ],
    });
    expect(out.plan_summary).toBe('A plan.');
    expect(out.reminders[0].every_n_weeks).toBe(1);
    expect(out.reminders[1].times_per_week).toBe(7);
  });
});
