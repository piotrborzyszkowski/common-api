/**
 * Structured-output JSON schemas for the plants AI functions.
 *
 * Every schema must stay valid for OpenAI strict structured outputs
 * (response_format json_schema, strict: true), which imposes two rules:
 *   1. every property must appear in `required` — optionality is expressed as
 *      a nullable type, never by omitting the key;
 *   2. every object must set additionalProperties: false.
 * The `strictObject` helper derives `required` from the property keys so those
 * two invariants cannot drift as the schema grows.
 */

// ──────────────────────────── Schema helpers ────────────────────────────

type Schema = Record<string, unknown>;

/** Object with all keys required and no extras — the strict-mode contract. */
function strictObject(properties: Record<string, Schema>, nullable = false): Schema {
  return {
    type: nullable ? ['object', 'null'] : 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const str: Schema = { type: 'string' };
const nullableStr: Schema = { type: ['string', 'null'] };
const num: Schema = { type: 'number' };
const int: Schema = { type: 'integer' };
const nullableInt: Schema = { type: ['integer', 'null'] };
const bool: Schema = { type: 'boolean' };
const nullableBool: Schema = { type: ['boolean', 'null'] };
const nullableNum: Schema = { type: ['number', 'null'] };

function enumOf(...values: string[]): Schema {
  return { type: 'string', enum: values };
}

/** Nullable enum — strict mode requires null to be a member of the enum list. */
function nullableEnumOf(...values: string[]): Schema {
  return { type: ['string', 'null'], enum: [...values, null] };
}

function arrayOf(items: Schema): Schema {
  return { type: 'array', items };
}

// ─────────────────────── v2 candidates (legacy fields) ───────────────────────

/** The prose fields every candidate still carries, for pre-v3 clients. */
const LEGACY_CANDIDATE_PROPS: Record<string, Schema> = {
  name: str,
  species: str,
  matchScore: int,
  notes: str,
  watering: str,
  light: str,
  otherCare: str,
  difficulty: enumOf('Easy', 'Moderate', 'Hard'),
  heightRange: str,
  soilType: str,
  phMin: num,
  phMax: num,
  phDescriptor: str,
};

// ─────────────────────── v3 structured care block ───────────────────────

const WATERING_SCHEMA = strictObject({
  need: enumOf('low', 'moderate', 'high'),
  patternType: enumOf('EVERY_N_DAYS', 'TIMES_PER_WEEK'),
  everyNDays: nullableInt,
  timesPerWeek: nullableInt,
  winterFactor: num,
  amount: enumOf('light', 'moderate', 'thorough'),
  method: enumOf('top', 'bottom', 'soak_and_dry', 'keep_evenly_moist', 'misting_only'),
  checkBeforeWatering: str,
});

const SUN_SCHEMA = strictObject({
  category: enumOf(
    'full_sun',
    'partial_sun',
    'bright_indirect',
    'partial_shade',
    'full_shade',
  ),
  minDirectHours: num,
  maxDirectHours: nullableNum,
  toleratesMiddaySun: bool,
});

const SOIL_SCHEMA = strictObject({
  types: arrayOf(
    enumOf(
      'loam',
      'sandy',
      'clay',
      'chalky',
      'silty',
      'peat',
      'standard_potting_mix',
      'cactus_mix',
      'orchid_bark',
      'ericaceous',
    ),
  ),
  drainage: enumOf('tolerates_wet', 'moderate', 'well_drained', 'very_well_drained'),
  phMin: num,
  phMax: num,
  phDescriptor: str,
  amendment: nullableStr,
});

const HUMIDITY_SCHEMA = strictObject({
  preferred: enumOf('dry', 'average', 'humid'),
  toleratesDryAir: bool,
  boost: nullableEnumOf('none', 'occasional_misting', 'pebble_tray', 'humidifier'),
});

const TEMPERATURE_SCHEMA = strictObject({
  idealMinC: num,
  idealMaxC: num,
  survivalMinC: num,
});

const TOXICITY_SCHEMA = strictObject({
  toxicToCats: bool,
  toxicToDogs: bool,
  toxicToHumans: bool,
  notes: nullableStr,
});

const OVERWINTERING_SCHEMA = strictObject(
  {
    minTempC: num,
    maxTempC: num,
    light: enumOf('dark_ok', 'bright'),
    notes: str,
  },
  true,
);

const WINTER_SCHEMA = strictObject(
  {
    survivesWinterOutdoors: bool,
    hardyToZone: nullableStr,
    needsCover: nullableBool,
    coverMethod: nullableEnumOf('mulch', 'fleece_wrap', 'move_to_sheltered_spot'),
    canOverwinterIndoors: nullableBool,
    overwintering: OVERWINTERING_SCHEMA,
    borderline: bool,
  },
  true,
);

const MIN_POT_SCHEMA = strictObject(
  {
    diameterCm: num,
    depthCm: num,
    volumeL: nullableNum,
  },
  true,
);

const CONTAINER_SCHEMA = strictObject(
  {
    potSuitable: bool,
    minPot: MIN_POT_SCHEMA,
    frostProofPotNeeded: nullableBool,
    notes: nullableStr,
  },
  true,
);

const CARE_SCHEMA = strictObject({
  watering: WATERING_SCHEMA,
  sun: SUN_SCHEMA,
  soil: SOIL_SCHEMA,
  humidity: HUMIDITY_SCHEMA,
  temperature: TEMPERATURE_SCHEMA,
  toxicity: TOXICITY_SCHEMA,
  winter: WINTER_SCHEMA,
  container: CONTAINER_SCHEMA,
});

/**
 * v3 candidates for F1/F2: the legacy prose fields plus the structured `care`
 * block and the identify-only `disambiguation` hint.
 *
 * `schemaVersion` is stamped by the server, not the model — keeping it out of
 * the model's schema means it can never come back wrong.
 */
export const CANDIDATES_V3_SCHEMA: Schema = strictObject({
  candidates: arrayOf(
    strictObject({
      ...LEGACY_CANDIDATE_PROPS,
      care: CARE_SCHEMA,
      disambiguation: nullableStr,
    }),
  ),
});

// ─────────────────────────────── Care plan ───────────────────────────────

/** F3 (care plan): { plan_summary, reminders: CarePlanReminder[] } */
export const CARE_PLAN_SCHEMA: Schema = strictObject({
  plan_summary: str,
  reminders: arrayOf(
    strictObject({
      category: enumOf('watering', 'fertilizing', 'pruning', 'winter_maintenance', 'other'),
      short_name: str,
      description: str,
      pattern_type: enumOf('EVERY_N_WEEKS', 'TIMES_PER_WEEK'),
      every_n_weeks: nullableInt,
      times_per_week: nullableInt,
      start_month_day: str,
      end_month_day: str,
      time_of_day: str,
    }),
  ),
});
