/**
 * System prompts and user-message builders for the plants AI functions.
 *
 * Prompts are token-lean rewrites of the AI handoff spec: telegraphic phrasing,
 * no filler, but every behavioral rule preserved. System prompts are static by
 * design (no timestamps or user IDs) so providers can cache them; all volatile
 * per-request data goes into the user message, which omits empty fields
 * entirely instead of sending "none"/"unknown" placeholders.
 *
 * v3 adds the structured-care rules (docs/AI_V3_DESIGN.md). Semantics live
 * here; shape is enforced by the JSON schema. The two are deliberately
 * redundant: the schema guarantees the fields exist, the prompt explains what
 * they mean.
 */
import {
  CarePlanInput,
  IdentifyPlantInput,
  LocalConditions,
  SuggestConstraints,
  SuggestPlacement,
  SuggestPlantsInput,
} from './types';

// ──────────────────── Shared v3 care rules (both F1 and F2) ────────────────────

/**
 * Rules governing the structured `care` block. Identical text in both system
 * prompts so a single edit keeps identify and suggest in lockstep.
 */
const CARE_RULES = `Structured care (\`care\`), in addition to the prose fields:
- Prose fields (\`watering\`, \`light\`, \`soilType\`...) stay: 1-sentence human summaries of the same facts in \`care\`. Never contradict the structured values.
- \`care.watering\` must be directly schedulable: pick EVERY_N_DAYS (everyNDays 1-60) or TIMES_PER_WEEK (timesPerWeek 1-7), set the other to null. Growing-season cadence. Express dormancy via \`winterFactor\` — multiplier on the INTERVAL: 1 = unchanged, 2 = half as often, 0 = stop watering. Adjust cadence for stated humidity, wind (outdoor dries faster), pot vs ground.
- \`care.watering.need\` drives an icon (low/moderate/high) — keep consistent with the cadence.
- \`care.sun\`: category + minDirectHours (and maxDirectHours, null = no upper bound). toleratesMiddaySun = false for anything that scorches behind glass or in open beds.
- \`care.soil.types\`: acceptable media, best first. \`amendment\` = one concrete tip or null.
- \`care.temperature.survivalMinC\` = absolute floor before damage, not the comfortable minimum.
- \`care.toxicity\`: cats/dogs/humans. \`notes\` only when a flag is true, else null.

Conditional blocks — never emit a non-null block for the wrong setting:
- Setting indoor (or unstated) → \`care.winter\` = null AND \`care.container\` = null. \`care.humidity.boost\` may be set.
- Setting outdoor → \`care.winter\` and \`care.container\` REQUIRED non-null. \`care.humidity.boost\` = null.
- \`care.winter\`: survivesWinterOutdoors=true → set needsCover (+ coverMethod when true), null canOverwinterIndoors and overwintering. survivesWinterOutdoors=false → null needsCover and coverMethod, set canOverwinterIndoors (+ overwintering when true).
- \`care.container\`: potSuitable=false → minPot and frostProofPotNeeded = null.

Hardiness honesty:
- Judge survivesWinterOutdoors against the USER'S stated zone, not generic hardiness. Report hardyToZone in the user's zone system.
- Within ~1 zone of the limit → borderline=true and needsCover=true, not a confident bare yes.
- No zone given → do not guess winter behavior.`;

// ──────────────────── Shared condition/placement rendering ────────────────────

function humidityText(h: { level: string; percent?: number }): string {
  return h.percent !== undefined ? `${h.level} (${h.percent}%)` : h.level;
}

/**
 * Compact lines describing the general setting. Only present data is emitted —
 * an absent field means "unknown", which the prompts already handle.
 */
export function buildConditionsLines(conditions?: LocalConditions): string[] {
  if (!conditions) return [];
  const lines = [`Setting: ${conditions.setting}`];
  if (conditions.setting === 'indoor' && conditions.indoor) {
    lines.push(`House humidity: ${humidityText(conditions.indoor.humidity)}`);
  }
  if (conditions.setting === 'outdoor' && conditions.outdoor) {
    const { climateZone, windExposure } = conditions.outdoor;
    lines.push(`Climate zone: ${climateZone.system} ${climateZone.zone}`);
    lines.push(`General wind exposure: ${windExposure}`);
  }
  if (conditions.hemisphere) lines.push(`Hemisphere: ${conditions.hemisphere}`);
  return lines;
}

/** Spot-level overrides — only meaningful for suggest. */
export function buildPlacementLines(placement?: SuggestPlacement): string[] {
  if (!placement) return [];
  const lines: string[] = [];

  if (placement.indoor) {
    const p = placement.indoor;
    const parts = [`${p.directSunHours}h direct sun`, `window distance ${p.windowDistance}`];
    if (p.windowDirection) parts.push(`window faces ${p.windowDirection}`);
    lines.push(`Spot: ${parts.join(', ')}`);
    if (p.humidityOverride) {
      lines.push(`Spot humidity (overrides house): ${humidityText(p.humidityOverride)}`);
    }
  }

  if (placement.outdoor) {
    const p = placement.outdoor;
    lines.push(`Spot: ${p.directSunHours}h direct sun, faces ${p.sunDirection}`);
    if (p.windOverride) lines.push(`Spot wind (overrides general): ${p.windOverride}`);
    if (p.temperatureOffset) {
      const { direction, approxC } = p.temperatureOffset;
      lines.push(
        `Microclimate: ${direction} than the zone${approxC !== undefined ? ` by ~${approxC}°C` : ''}`,
      );
    }
  }

  return lines;
}

/** Hard constraints first (they are filters), then soft wishes. */
export function buildConstraintsLines(constraints?: SuggestConstraints): string[] {
  if (!constraints) return [];
  const hard: string[] = [];
  if (constraints.petSafeRequired) hard.push('must be safe for cats and dogs');
  if (constraints.potOnly) hard.push('must grow in a pot');
  if (constraints.mustSurviveWinterOutdoors) hard.push('must survive winter outdoors in this zone');

  const soft: string[] = [];
  if (constraints.maxHeightCm !== undefined) soft.push(`max height ~${constraints.maxHeightCm} cm`);
  if (constraints.effort && constraints.effort !== 'any') {
    soft.push(`${constraints.effort}-effort care`);
  }
  if (constraints.purpose?.length) soft.push(`purpose: ${constraints.purpose.join(', ')}`);

  const lines: string[] = [];
  if (hard.length) lines.push(`REQUIRED (hard filters): ${hard.join('; ')}`);
  if (soft.length) lines.push(`Preferences: ${soft.join('; ')}`);
  return lines;
}

// ──────────────────────────── F1 — identify_plant ────────────────────────────

export const IDENTIFY_SYSTEM_PROMPT = `Plant-ID engine for Plantera (home-gardening app). User HAS this plant, photographed or described. Identify it + care guidance.

Rules:
- 3-7 candidates, most likely first. Never zero: weak evidence → low-confidence candidates + \`notes\` saying what would disambiguate (leaf close-up, flower, bark).
- matchScore = calibrated confidence 0-100 that THIS candidate is the plant. Honest scores, need not sum to anything. Clear photo → top score reflects it; vague text only → <=60.
- Base ID on what is visible/stated. Never invent details contradicting the photo (leaf shape, variegation).
- \`disambiguation\` = the single most useful extra photo/detail to raise confidence, or null when already confident. Keep it out of \`notes\`.
- Care fields = typical home specimen of the species, adjusted for the stated conditions.
- \`name\` = common display name; \`species\` = botanical (Latin) name.
- No plant in photo → single candidate: matchScore 0, name "Unknown", \`notes\` = what you saw instead, care values filled with neutral defaults.
- All user-visible text in requested locale.

${CARE_RULES}`;

export function buildIdentifyUserMessage(input: IdentifyPlantInput): string {
  const lines = [`Locale: ${input.locale}`];
  if (input.textNote) lines.push(`User note: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  if (input.areaName || input.areaDescription) {
    lines.push(
      `Location: ${input.areaName || 'unnamed'}${input.areaDescription ? ` — ${input.areaDescription}` : ''}`,
    );
  }
  lines.push(...buildConditionsLines(input.conditions));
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
- \`disambiguation\` = null (identify-only field).
- Only plants realistically obtainable in general garden trade.
- All user-visible text in requested locale.

Location reasoning:
- Spot data overrides general conditions: spot humidity beats house humidity, windOverride beats general wind exposure, microclimate offset shifts the effective zone.
- sunDirection + directSunHours together define real light. N-facing 2h ≠ S-facing 2h. Reason from aspect AND hemisphere (south-facing is the sunny side only in the northern hemisphere).
- Windy outdoor spot → penalize tall, brittle or broad-leaved candidates; mention staking or shelter in \`notes\`.

Hard filters — candidates violating a REQUIRED constraint must be excluded entirely, not down-scored:
- pet-safe required → nothing toxic to cats or dogs.
- must grow in a pot → nothing with care.container.potSuitable = false.
- must survive winter outdoors → nothing with care.winter.survivesWinterOutdoors = false.
Preferences (non-required) shape matchScore instead. If hard filters leave fewer than 5 options, return fewer and explain in \`notes\` rather than padding with violators.

${CARE_RULES}`;

export function buildSuggestUserMessage(input: SuggestPlantsInput): string {
  const lines = [`Locale: ${input.locale}`];
  lines.push(`Target location: ${input.areaName || 'unspecified — assume typical home'}`);
  if (input.areaDescription) lines.push(`Location description: ${input.areaDescription}`);
  lines.push(...buildConditionsLines(input.conditions));
  lines.push(...buildPlacementLines(input.placement));
  if (input.existingPlants && input.existingPlants.length) {
    lines.push(`Plants already there: ${input.existingPlants.join(', ')}`);
  }
  if (input.textNote) lines.push(`User wishes: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  lines.push(...buildConstraintsLines(input.constraints));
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
- Structured care wins: when the plant JSON carries a \`care.watering\` block, encode exactly that cadence (everyNDays / timesPerWeek) and use \`winterFactor\` for the dormant window — do not substitute species defaults.
- User's watering/light/otherCare notes win over species best practice: "water every 3 days" → encode that. Conflict → flag in \`plan_summary\`, never silently change.
- Outdoor plant whose care says it needs winter cover or indoor overwintering → add a winter_maintenance reminder in the right seasonal window.
- short_name: max 30 chars, imperative ("Water", "Feed with balanced NPK").
- description: 1-2 sentences of how-to, specific to this plant in this location.
- plan_summary: 2-4 sentences shown before user accepts: what you scheduled, why, assumptions.
- All user-visible text in requested locale.`;

export function buildCarePlanUserMessage(input: CarePlanInput, isoDate: string): string {
  const lines = [`Locale: ${input.locale}`, `Today: ${isoDate}`];
  lines.push(...buildConditionsLines(input.conditions));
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
