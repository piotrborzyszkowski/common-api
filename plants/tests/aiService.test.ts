/**
 * Unit tests for the care-plan clamp — the one piece of post-processing that
 * still lives in aiService (candidate/profile normalisation is covered by
 * aiNormalize.test.ts).
 *
 * This clamp is data-integrity, not cosmetics: the client generates reminder
 * occurrences by advancing a date cursor by the interval, so a zero-length step
 * is an infinite loop that freezes the app. It also settles what the JSON schema
 * cannot express — category derivation, activity/variant pairing, and the
 * calendar-vs-plantedAt dating split.
 */
import { clampCarePlanReminder, normalizeCarePlan } from '../src/services/aiService';
import { CarePlanReminder } from '../src/llm/types';

function reminder(overrides: Partial<CarePlanReminder>): CarePlanReminder {
  return {
    activity: 'water',
    variant: null,
    category: 'watering',
    short_name: 'Water',
    description: 'Water the plant.',
    pattern_type: 'EVERY_N_WEEKS',
    every_n_weeks: 1,
    times_per_week: null,
    anchor: 'calendar',
    start_month_day: '01-01',
    end_month_day: '12-31',
    duration_weeks: null,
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

describe('clampCarePlanReminder (activity vocabulary)', () => {
  it('derives category from activity, ignoring whatever the model sent', () => {
    // The schema does not ask for `category` at all, but a model echoing the old
    // contract — or a mock — can still supply a contradicting one.
    const out = clampCarePlanReminder(
      reminder({ activity: 'prune', category: 'watering' as never }),
    );
    expect(out.category).toBe('pruning');
  });

  it.each([
    ['water', 'watering'],
    ['fertilize', 'fertilizing'],
    ['deadhead', 'pruning'],
    ['harvest', 'pruning'],
    ['move_indoors', 'winter_maintenance'],
    ['repot', 'other'],
  ] as const)('maps %s to category %s', (activity, category) => {
    expect(clampCarePlanReminder(reminder({ activity })).category).toBe(category);
  });

  it('falls back to "other" for an activity outside the vocabulary', () => {
    const out = clampCarePlanReminder(reminder({ activity: 'photosynthesize' as never }));
    expect(out.activity).toBe('other');
    expect(out.category).toBe('other');
    // short_name survives — it is what the client renders for "other".
    expect(out.short_name).toBe('Water');
  });

  it('keeps a variant that is legal for its activity', () => {
    expect(clampCarePlanReminder(reminder({ activity: 'prune', variant: 'renovation' })).variant)
      .toBe('renovation');
    expect(clampCarePlanReminder(reminder({ activity: 'fertilize', variant: 'high_potash' })).variant)
      .toBe('high_potash');
  });

  it('drops a variant borrowed from a different activity', () => {
    // "high_potash" is a real variant, just not one pruning can take.
    expect(clampCarePlanReminder(reminder({ activity: 'prune', variant: 'high_potash' })).variant)
      .toBeNull();
    expect(clampCarePlanReminder(reminder({ activity: 'water', variant: 'coppice' })).variant)
      .toBeNull();
  });

  it('drops any variant on an activity that takes none', () => {
    expect(clampCarePlanReminder(reminder({ activity: 'weed', variant: 'bark' })).variant).toBeNull();
    expect(clampCarePlanReminder(reminder({ activity: 'other', variant: 'wipe' })).variant).toBeNull();
  });
});

describe('clampCarePlanReminder (anchor / window pairing)', () => {
  const planted = {
    activity: 'water_establishment' as const,
    anchor: 'planted_at' as const,
    duration_weeks: 8,
    start_month_day: null,
    end_month_day: null,
  };

  it('nulls the month-days on a plantedAt-anchored reminder', () => {
    const out = clampCarePlanReminder(
      reminder({ ...planted, start_month_day: '04-01', end_month_day: '06-30' }),
    );
    expect(out.anchor).toBe('planted_at');
    expect(out.duration_weeks).toBe(8);
    expect(out.start_month_day).toBeNull();
    expect(out.end_month_day).toBeNull();
  });

  it('nulls duration_weeks on a calendar reminder', () => {
    const out = clampCarePlanReminder(reminder({ anchor: 'calendar', duration_weeks: 8 }));
    expect(out.duration_weeks).toBeNull();
    expect(out.start_month_day).toBe('01-01');
  });

  it('falls back to a default establishment window rather than losing the reminder', () => {
    for (const duration of [null, 0, -4, 0.2]) {
      const out = clampCarePlanReminder(reminder({ ...planted, duration_weeks: duration }));
      expect(out.duration_weeks).toBe(12);
    }
  });

  it('floors a fractional duration', () => {
    expect(clampCarePlanReminder(reminder({ ...planted, duration_weeks: 6.7 })).duration_weeks)
      .toBe(6);
  });

  it('repairs a malformed month-day to the year-round window', () => {
    const out = clampCarePlanReminder(
      reminder({ start_month_day: 'March', end_month_day: '13-45' }),
    );
    expect(out.start_month_day).toBe('01-01');
    expect(out.end_month_day).toBe('12-31');
  });

  it('rejects a day the month does not have but allows 02-29', () => {
    expect(clampCarePlanReminder(reminder({ start_month_day: '04-31' })).start_month_day)
      .toBe('01-01');
    expect(clampCarePlanReminder(reminder({ start_month_day: '02-29' })).start_month_day)
      .toBe('02-29');
  });

  it('keeps a window that wraps the year end', () => {
    const out = clampCarePlanReminder(
      reminder({ start_month_day: '11-01', end_month_day: '02-28' }),
    );
    expect(out.start_month_day).toBe('11-01');
    expect(out.end_month_day).toBe('02-28');
  });

  it('degrades an unknown anchor to the calendar scheme', () => {
    const out = clampCarePlanReminder(reminder({ anchor: 'lunar' as never, duration_weeks: 4 }));
    expect(out.anchor).toBe('calendar');
    expect(out.duration_weeks).toBeNull();
    expect(out.start_month_day).toBe('01-01');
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
