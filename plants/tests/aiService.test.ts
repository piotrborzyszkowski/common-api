/**
 * Unit tests for the AI service post-processing helpers — the pieces that
 * protect the client from model output it must never trust (cadence clamping,
 * score normalization). Pure functions; no network, no DynamoDB.
 */
import {
  clampCarePlanReminder,
  normalizeCandidates,
  normalizeCarePlan,
} from '../src/services/aiService';
import { CarePlanReminder, PlantAISuggestion } from '../src/llm/types';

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

describe('normalizeCandidates', () => {
  function candidate(overrides: Partial<PlantAISuggestion>): PlantAISuggestion {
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
      ...overrides,
    };
  }

  it('sorts candidates by matchScore descending', () => {
    const out = normalizeCandidates({
      candidates: [
        candidate({ name: 'low', matchScore: 10 }),
        candidate({ name: 'high', matchScore: 90 }),
        candidate({ name: 'mid', matchScore: 55 }),
      ],
    });
    expect(out.candidates.map((c) => c.name)).toEqual(['high', 'mid', 'low']);
  });

  it('clamps matchScore into 0-100 integers', () => {
    const out = normalizeCandidates({
      candidates: [
        candidate({ matchScore: 140 }),
        candidate({ matchScore: -5 }),
        candidate({ matchScore: 66.6 }),
      ],
    });
    expect(out.candidates.map((c) => c.matchScore)).toEqual([100, 67, 0]);
  });

  it('tolerates a missing candidates array', () => {
    const out = normalizeCandidates({ candidates: undefined as never });
    expect(out.candidates).toEqual([]);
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
