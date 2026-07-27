/**
 * Unit tests for the care-plan cadence clamp — the one piece of post-processing
 * that still lives in aiService (candidate/profile normalisation is covered by
 * aiNormalize.test.ts).
 *
 * This clamp is data-integrity, not cosmetics: the client generates reminder
 * occurrences by advancing a date cursor by the interval, so a zero-length step
 * is an infinite loop that freezes the app.
 */
import { clampCarePlanReminder, normalizeCarePlan } from '../src/services/aiService';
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
    expect(clampCarePlanReminder(reminder({ every_n_weeks: null })).every_n_weeks).toBe(1);
  });

  it('clamps times_per_week into 1-7', () => {
    const base = { pattern_type: 'TIMES_PER_WEEK' as const, every_n_weeks: null };
    expect(clampCarePlanReminder(reminder({ ...base, times_per_week: 9 })).times_per_week).toBe(7);
    expect(clampCarePlanReminder(reminder({ ...base, times_per_week: 0 })).times_per_week).toBe(1);
    expect(clampCarePlanReminder(reminder({ ...base, times_per_week: 3 })).times_per_week).toBe(3);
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

  it('tolerates a missing reminders array', () => {
    const out = normalizeCarePlan({ plan_summary: 'x', reminders: undefined as never });
    expect(out.reminders).toEqual([]);
  });
});
