/**
 * Unit tests for the care-plan cadence clamp — the one piece of post-processing
 * that still lives in aiService (candidate/profile normalisation is covered by
 * aiNormalize.test.ts).
 *
 * This clamp is data-integrity, not cosmetics: the client generates reminder
 * occurrences by advancing a date cursor by the interval, so a zero-length step
 * is an infinite loop that freezes the app.
 */
import {
  clampCarePlanReminder,
  confidenceFromLogprobs,
  normalizeCarePlan,
  sttLanguageOf,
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

// ──────────────────────── F6 — speech-to-text helpers ────────────────────────

describe('sttLanguageOf', () => {
  it('reduces a BCP-47 tag to the ISO-639-1 code the engine takes', () => {
    expect(sttLanguageOf('pl')).toBe('pl');
    expect(sttLanguageOf('pl-PL')).toBe('pl');
    expect(sttLanguageOf('pt-BR')).toBe('pt');
    expect(sttLanguageOf('EN-gb')).toBe('en');
  });

  it('returns undefined for tags with no 2-letter code, leaving auto-detect on', () => {
    // Forcing a wrong language is worse than detecting it: Polish plant names
    // through an English model come back unusable.
    expect(sttLanguageOf('haw')).toBeUndefined();
    expect(sttLanguageOf('')).toBeUndefined();
  });
});

describe('confidenceFromLogprobs', () => {
  it('turns mean token logprob into a 0-100 score with a band', () => {
    // exp(-0.02) ≈ 0.98 per token.
    expect(confidenceFromLogprobs([{ logprob: -0.02 }, { logprob: -0.02 }])).toEqual({
      score: 98,
      band: 'high',
    });
    expect(confidenceFromLogprobs([{ logprob: -1.5 }])).toEqual({ score: 22, band: 'low' });
  });

  it('is null when the engine reported nothing usable', () => {
    expect(confidenceFromLogprobs(undefined)).toBeNull();
    expect(confidenceFromLogprobs([])).toBeNull();
    expect(confidenceFromLogprobs([{}, { logprob: NaN }])).toBeNull();
  });
});
