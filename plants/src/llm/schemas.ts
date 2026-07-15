/**
 * Structured-output JSON schemas for the plants AI functions.
 *
 * Taken verbatim from the AI handoff spec. Every schema uses
 * additionalProperties: false and a complete required list, which makes them
 * valid for OpenAI strict structured outputs (response_format json_schema,
 * strict: true).
 */

/** Shared by F1 (identify) and F2 (suggest): { candidates: PlantAISuggestion[] } */
export const CANDIDATES_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          species: { type: 'string' },
          matchScore: { type: 'integer' },
          notes: { type: 'string' },
          watering: { type: 'string' },
          light: { type: 'string' },
          otherCare: { type: 'string' },
          difficulty: { type: 'string', enum: ['Easy', 'Moderate', 'Hard'] },
          heightRange: { type: 'string' },
          soilType: { type: 'string' },
          phMin: { type: 'number' },
          phMax: { type: 'number' },
          phDescriptor: { type: 'string' },
        },
        required: [
          'name',
          'species',
          'matchScore',
          'notes',
          'watering',
          'light',
          'otherCare',
          'difficulty',
          'heightRange',
          'soilType',
          'phMin',
          'phMax',
          'phDescriptor',
        ],
        additionalProperties: false,
      },
    },
  },
  required: ['candidates'],
  additionalProperties: false,
};

/** F3 (care plan): { plan_summary, reminders: CarePlanReminder[] } */
export const CARE_PLAN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    plan_summary: { type: 'string' },
    reminders: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['watering', 'fertilizing', 'pruning', 'winter_maintenance', 'other'],
          },
          short_name: { type: 'string' },
          description: { type: 'string' },
          pattern_type: { type: 'string', enum: ['EVERY_N_WEEKS', 'TIMES_PER_WEEK'] },
          every_n_weeks: { type: ['integer', 'null'] },
          times_per_week: { type: ['integer', 'null'] },
          start_month_day: { type: 'string' },
          end_month_day: { type: 'string' },
          time_of_day: { type: 'string' },
        },
        required: [
          'category',
          'short_name',
          'description',
          'pattern_type',
          'every_n_weeks',
          'times_per_week',
          'start_month_day',
          'end_month_day',
          'time_of_day',
        ],
        additionalProperties: false,
      },
    },
  },
  required: ['plan_summary', 'reminders'],
  additionalProperties: false,
};
