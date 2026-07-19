/**
 * System prompts and user-message builders for the plants AI functions.
 *
 * Prompts are token-lean rewrites of the AI handoff spec: telegraphic phrasing,
 * no filler, but every behavioral rule preserved. System prompts are static by
 * design (no timestamps or user IDs) so providers can cache them; all volatile
 * per-request data goes into the user message, which omits empty fields
 * entirely instead of sending "none"/"unknown" placeholders.
 */
import { CarePlanInput, IdentifyPlantInput, SuggestPlantsInput } from './types';

// ──────────────────────────── F1 — identify_plant ────────────────────────────

export const IDENTIFY_SYSTEM_PROMPT = `Plant-ID engine for Plantera (home-gardening app). User HAS this plant, photographed or described. Identify it + care guidance.

Rules:
- 3-7 candidates, most likely first. Never zero: weak evidence → low-confidence candidates + \`notes\` saying what would disambiguate (leaf close-up, flower, bark).
- matchScore = calibrated confidence 0-100 that THIS candidate is the plant. Honest scores, need not sum to anything. Clear photo → top score reflects it; vague text only → <=60.
- Base ID on what is visible/stated. Never invent details contradicting the photo (leaf shape, variegation).
- Care fields = typical home specimen of the species, adjusted for stated conditions (indoor/outdoor, area, hemisphere/climate).
- \`watering\`: actionable + specific (interval + method), e.g. "Every 7-10 days; let top 2-3 cm of soil dry out first."
- \`name\` = common display name; \`species\` = botanical (Latin) name.
- No plant in photo → single candidate: matchScore 0, name "Unknown", \`notes\` = what you saw instead.
- All user-visible text in requested locale.`;

export function buildIdentifyUserMessage(input: IdentifyPlantInput): string {
  const lines = [`Locale: ${input.locale}`];
  if (input.textNote) lines.push(`User note: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  if (input.areaName || input.areaDescription) {
    lines.push(
      `Location: ${input.areaName || 'unnamed'}${input.areaDescription ? ` — ${input.areaDescription}` : ''}`,
    );
  }
  if (input.climateContext) lines.push(`Climate: ${input.climateContext}`);
  lines.push('Identify the plant.');
  return lines.join('\n');
}

// ──────────────────────── F2 — suggest_plants_for_area ───────────────────────

export const SUGGEST_SYSTEM_PROMPT = `Plant-recommendation engine for Plantera (home-gardening app). User WANTS a new plant for a specific location and described their wishes.

Rules:
- 5-10 recommendations, best fit first.
- matchScore = 0-100 suitability for THIS location + THESE wishes: fit to described light/temperature/humidity, fit to stated preferences (size, style, effort, flowering, pet-safety...), and forgiveness for user's implied skill level.
- Diversity: vary genus, size, look unless user asked narrow. Not 7 aroids.
- Wishes conflict with conditions (e.g. "fruiting citrus" for dark north room) → still answer: closest realistic options, state compromise in \`notes\`.
- Area photo provided → read light level, space, style from it.
- Care fields = care in the *target* location specifically.
- \`name\` = common display name; \`species\` = botanical (Latin) name.
- Only plants realistically obtainable in general garden trade.
- All user-visible text in requested locale.`;

export function buildSuggestUserMessage(input: SuggestPlantsInput): string {
  const lines = [`Locale: ${input.locale}`];
  lines.push(`Target location: ${input.areaName || 'unspecified — assume typical home'}`);
  if (input.areaDescription) lines.push(`Location description: ${input.areaDescription}`);
  if (input.existingPlants && input.existingPlants.length) {
    lines.push(`Plants already there: ${input.existingPlants.join(', ')}`);
  }
  if (input.textNote) lines.push(`User wishes: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  if (input.climateContext) lines.push(`Climate: ${input.climateContext}`);
  lines.push('Recommend plants for this location.');
  return lines.join('\n');
}

// ──────────────────────────── F3 — generate_care_plan ────────────────────────

export const CARE_PLAN_SYSTEM_PROMPT = `Care-plan engine for Plantera. Given one plant + where it lives, design its recurring care schedule as reminders.

Reminder model:
- category: "watering" | "fertilizing" | "pruning" | "winter_maintenance" | "other".
- pattern_type "EVERY_N_WEEKS" (every_n_weeks >= 1) OR "TIMES_PER_WEEK" (times_per_week 1-7). Pick whichever fits the natural cadence; never encode "daily" as EVERY_N_WEEKS.
- start_month_day / end_month_day: "MM-DD" seasonal window when active. May wrap year end (e.g. 11-01 to 02-28 for winter care). Year-round = 01-01 to 12-31.
- time_of_day: "HH:MM" 24h. Default 09:00; other times only when it genuinely matters (e.g. evening watering in hot climates).

Rules:
- 2-6 reminders. Every plant gets watering unless its care notes say otherwise. fertilizing/pruning/winter_maintenance only when they apply to the species.
- Adjust cadence + windows to given hemisphere/climate. Hemisphere unknown → assume northern, say so in \`plan_summary\`.
- User's watering/light/otherCare notes win: "water every 3 days" → encode that, don't override. Conflict with species best practice → flag in \`plan_summary\`, never silently change.
- short_name: max 30 chars, imperative ("Water", "Feed with balanced NPK").
- description: 1-2 sentences of how-to, specific to this plant in this location.
- plan_summary: 2-4 sentences shown before user accepts: what you scheduled, why, assumptions.
- All user-visible text in requested locale.`;

export function buildCarePlanUserMessage(input: CarePlanInput, isoDate: string): string {
  const lines = [`Locale: ${input.locale}`, `Today: ${isoDate}`];
  if (input.climateContext) lines.push(`Hemisphere/climate: ${input.climateContext}`);
  lines.push(`Plant (JSON): ${JSON.stringify(input.plant)}`);
  lines.push(
    `Location (JSON): ${input.area ? JSON.stringify(input.area) : 'unassigned — assume indoors'}`,
  );
  if (input.existingReminders && input.existingReminders.length) {
    lines.push(
      `Existing reminders (avoid duplicates): ${JSON.stringify(input.existingReminders)}`,
    );
  }
  lines.push('Design the care plan.');
  return lines.join('\n');
}
