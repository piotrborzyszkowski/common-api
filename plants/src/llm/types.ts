/**
 * Domain types for the plants AI endpoints (/v2/ai/*).
 *
 * These mirror the mobile app's models field-for-field (see the handoff spec)
 * so responses drop into the client's data layer with no translation. Keep
 * field names and enum values exact.
 */

/** A plant suggestion — F1 (identify) and F2 (suggest) return arrays of these. */
export interface PlantAISuggestion {
  name: string; // common display name
  species: string; // botanical (Latin) name
  matchScore: number; // 0-100 integer; >=80 "Perfect", >=50 "Good", else "OK"
  notes: string;
  watering: string; // actionable: interval + method
  light: string;
  otherCare: string;
  difficulty: 'Easy' | 'Moderate' | 'Hard';
  heightRange: string; // e.g. "30–60 cm"
  soilType: string;
  phMin: number;
  phMax: number;
  phDescriptor: string; // e.g. "slightly acidic"
}

export type ReminderCategory =
  | 'pruning'
  | 'fertilizing'
  | 'watering'
  | 'winter_maintenance'
  | 'other';

export type ReminderPatternType = 'EVERY_N_WEEKS' | 'TIMES_PER_WEEK';

/**
 * F3 care-plan reminders map onto the client's CreateReminderInput (the client
 * injects plant_id/plant_name).
 *
 * CRITICAL cadence rule (data-integrity, not cosmetic): the client generates
 * reminder occurrences by advancing a date cursor by the interval.
 * every_n_weeks = 0 or times_per_week > 7 produces a 0-day step → infinite
 * loop that freezes the app. The server MUST clamp after parsing — see
 * clampCarePlanReminder in services/aiService.
 */
export interface CarePlanReminder {
  category: ReminderCategory;
  short_name: string; // imperative, <= 30 chars
  description: string;
  pattern_type: ReminderPatternType;
  every_n_weeks: number | null; // set when EVERY_N_WEEKS, >= 1
  times_per_week: number | null; // set when TIMES_PER_WEEK, 1-7
  start_month_day: string; // "MM-DD"
  end_month_day: string; // "MM-DD" (may wrap year-end)
  time_of_day: string; // "HH:MM" 24h, default "09:00"
}

export interface CarePlanResponse {
  plan_summary: string; // 2-4 sentences, shown before user accepts
  reminders: CarePlanReminder[]; // 2-6 items, cadences clamped server-side
}

export interface CandidatesResponse {
  candidates: PlantAISuggestion[];
}

// ──────────────────────────── Request inputs ────────────────────────────

export interface IdentifyPlantInput {
  photoBase64?: string;
  mediaType?: string;
  textNote?: string;
  voiceTranscript?: string;
  areaName?: string;
  areaDescription?: string;
  climateContext?: string;
  locale: string;
}

export interface SuggestPlantsInput {
  photoBase64?: string;
  mediaType?: string;
  areaName?: string;
  areaDescription?: string;
  existingPlants?: string[];
  textNote?: string;
  voiceTranscript?: string;
  climateContext?: string;
  locale: string;
}

export interface CarePlanInput {
  plant: Record<string, unknown>;
  area?: Record<string, unknown> | null;
  existingReminders?: unknown[];
  climateContext?: string;
  locale: string;
}
