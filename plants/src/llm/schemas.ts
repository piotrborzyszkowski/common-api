/**
 * Structured-output JSON schemas for the plants AI functions — contract v4.
 *
 * Every schema must stay valid for OpenAI strict structured outputs
 * (response_format json_schema, strict: true), which imposes two rules:
 *   1. every property must appear in `required` — optionality is expressed as a
 *      nullable type, never by omitting the key;
 *   2. every object must set additionalProperties: false.
 * `strictObject` derives `required` from the property keys so those invariants
 * cannot drift as the schema grows, and `nullableEnumOf` remembers that a
 * nullable enum must list null as a member.
 *
 * Note what is deliberately NOT in these schemas: `schemaVersion` and `outcome`
 * filtering are stamped/decided server-side. A field the model cannot emit is a
 * field it cannot get wrong.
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
const nullableNum: Schema = { type: ['number', 'null'] };
const int: Schema = { type: 'integer' };
const nullableInt: Schema = { type: ['integer', 'null'] };
const bool: Schema = { type: 'boolean' };
const nullableBool: Schema = { type: ['boolean', 'null'] };
const strArray: Schema = { type: 'array', items: str };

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

function enumArray(...values: string[]): Schema {
  return arrayOf(enumOf(...values));
}

// ──────────────────────────── Vocabulary ────────────────────────────

const SOIL_TEXTURES = ['sandy', 'loam', 'clay', 'chalky', 'peaty'] as const;
const DRAINAGE = ['free_draining', 'average', 'slow', 'waterlogged'] as const;
const PH_BANDS = ['acidic', 'neutral', 'alkaline'] as const;
const SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const;
const PLANT_TYPES = [
  'tree',
  'conifer',
  'shrub',
  'climber',
  'perennial',
  'bulb',
  'grass',
  'fern',
  'succulent',
  'cactus',
  'herb',
  'vegetable',
  'fruit',
  'aquatic',
] as const;

const seasonArray = enumArray(...SEASONS);

// ──────────────────────────── Shared fragments ───────────────────────────────

const IDENTITY_SCHEMA = strictObject({
  commonName: str,
  alsoKnownAs: strArray,
  botanicalName: str,
  genus: str,
  family: str,
  cultivar: nullableStr,
});

const CERTAINTY_SCHEMA = strictObject(
  {
    score: int,
    band: enumOf('very_high', 'high', 'medium'),
  },
  true,
);

const MATCH_SCHEMA = strictObject(
  {
    score: int,
    band: enumOf('excellent', 'good', 'fair'),
  },
  true,
);

const RANGE_SCHEMA = strictObject({ min: num, max: num });

const SIZE_SCHEMA = strictObject({
  matureHeightCm: RANGE_SCHEMA,
  matureSpreadCm: RANGE_SCHEMA,
  spreadIndefinite: bool,
  yearsToMature: nullableInt,
  supportRequired: bool,
  plantingSpacingCm: nullableNum,
});

const SUN_SCHEMA = strictObject({
  outdoor: nullableEnumOf('full_sun', 'partial_sun', 'partial_shade', 'full_shade'),
  indoor: nullableEnumOf('bright_indirect', 'medium_light', 'low_light'),
  minDirectHours: num,
  maxDirectHours: nullableNum,
  toleratesMiddaySun: bool,
  note: nullableStr,
});

/** Card-level soil facts — the subset needed to render and filter. */
const SOIL_SUMMARY_PROPS: Record<string, Schema> = {
  texturesTolerated: enumArray(...SOIL_TEXTURES),
  drainageTolerated: enumArray(...DRAINAGE),
  phTolerated: enumArray(...PH_BANDS),
  phPreferred: enumOf(...PH_BANDS),
};

const SOIL_SUMMARY_SCHEMA = strictObject(SOIL_SUMMARY_PROPS);

const SOIL_FULL_SCHEMA = strictObject({
  ...SOIL_SUMMARY_PROPS,
  moisturePreferred: enumOf('dry', 'average', 'moist', 'wet'),
  waterloggingTolerance: enumOf('none', 'occasional', 'tolerant'),
  phRange: strictObject({ min: num, max: num }, true),
  pottingMix: nullableEnumOf('standard', 'ericaceous', 'cactus_succulent', 'orchid_bark'),
  amendment: nullableStr,
});

const SAFETY_SCHEMA = strictObject({
  toxicToCats: bool,
  toxicToDogs: bool,
  toxicToHumans: bool,
  thorny: bool,
  notes: nullableStr,
});

const HARDINESS_SUMMARY_PROPS: Record<string, Schema> = {
  survivesWinterOutdoors: bool,
  hardyToZone: nullableStr,
  borderline: bool,
};

const HARDINESS_SUMMARY_SCHEMA = strictObject(HARDINESS_SUMMARY_PROPS, true);

const HARDINESS_FULL_SCHEMA = strictObject(
  {
    ...HARDINESS_SUMMARY_PROPS,
    needsCover: nullableBool,
    coverMethod: nullableEnumOf('mulch', 'fleece_wrap', 'move_to_sheltered_spot'),
    canOverwinterIndoors: nullableBool,
    overwintering: strictObject(
      {
        minTempC: num,
        maxTempC: num,
        light: enumOf('dark_ok', 'bright'),
        notes: str,
      },
      true,
    ),
  },
  true,
);

const WATERING_SCHEMA = strictObject({
  need: enumOf('low', 'moderate', 'high'),
  patternType: enumOf('EVERY_N_DAYS', 'TIMES_PER_WEEK'),
  everyNDays: nullableInt,
  timesPerWeek: nullableInt,
  winterFactor: num,
  amount: enumOf('light', 'moderate', 'thorough'),
  method: enumOf('top', 'bottom', 'soak_and_dry', 'keep_evenly_moist', 'misting_only'),
  checkBeforeWatering: str,
  establishmentWeeks: nullableInt,
  rainfallSufficientWhenEstablished: bool,
});

const CONTAINER_SCHEMA = strictObject({
  potSuitable: bool,
  minPot: strictObject(
    {
      diameterCm: num,
      depthCm: num,
      volumeL: nullableNum,
    },
    true,
  ),
  frostProofPotNeeded: nullableBool,
  repotEveryYears: nullableInt,
  notes: nullableStr,
});

// ──────────────────── Candidate list (identify + suggest) ────────────────────

/**
 * One shared candidate shape for both list endpoints, with `certainty` and
 * `match` both nullable — the server nulls whichever does not apply, so clients
 * parse candidates through a single path regardless of endpoint.
 */
const CANDIDATE_SCHEMA = strictObject({
  identity: IDENTITY_SCHEMA,
  certainty: CERTAINTY_SCHEMA,
  match: MATCH_SCHEMA,
  headline: str,
  difficulty: enumOf('Easy', 'Moderate', 'Hard'),
  plantType: enumOf(...PLANT_TYPES),
  lifecycle: enumOf('annual', 'biennial', 'perennial'),
  foliageRetention: enumOf('evergreen', 'semi_evergreen', 'deciduous'),
  growthRate: enumOf('slow', 'moderate', 'fast'),
  spreadHabit: enumOf('clumping', 'spreading', 'runner'),
  size: SIZE_SCHEMA,
  sun: SUN_SCHEMA,
  soil: SOIL_SUMMARY_SCHEMA,
  wateringNeed: enumOf('low', 'moderate', 'high'),
  safety: SAFETY_SCHEMA,
  hardiness: HARDINESS_SUMMARY_SCHEMA,
  potSuitable: bool,
  disambiguation: nullableStr,
});

/**
 * Identify. `outcome` is asked of the model (it knows whether it recognised
 * anything) but re-derived server-side after the certainty floor is applied, so
 * the two can never disagree in the response.
 */
export const IDENTIFY_SCHEMA: Schema = strictObject({
  outcome: enumOf('identified', 'uncertain', 'no_plant_detected'),
  candidates: arrayOf(CANDIDATE_SCHEMA),
  guidance: nullableStr,
});

export const SUGGEST_SCHEMA: Schema = strictObject({
  outcome: enumOf('ok', 'no_matches'),
  candidates: arrayOf(CANDIDATE_SCHEMA),
  guidance: nullableStr,
});

// ──────────────────────────── Plant profile ──────────────────────────────────

export const PLANT_PROFILE_SCHEMA: Schema = strictObject({
  profile: strictObject({
    identity: IDENTITY_SCHEMA,
    summary: str,
    difficulty: enumOf('Easy', 'Moderate', 'Hard'),
    plantType: enumOf(...PLANT_TYPES),
    lifecycle: enumOf('annual', 'biennial', 'perennial'),
    foliageRetention: enumOf('evergreen', 'semi_evergreen', 'deciduous'),
    growthRate: enumOf('slow', 'moderate', 'fast'),
    spreadHabit: enumOf('clumping', 'spreading', 'runner'),
    size: SIZE_SCHEMA,
    sun: SUN_SCHEMA,
    soil: SOIL_FULL_SCHEMA,
    watering: WATERING_SCHEMA,
    humidity: strictObject({
      preferred: enumOf('dry', 'average', 'humid'),
      toleratesDryAir: bool,
      boost: nullableEnumOf('none', 'occasional_misting', 'pebble_tray', 'humidifier'),
    }),
    temperature: strictObject({
      idealMinC: num,
      idealMaxC: num,
      survivalMinC: num,
    }),
    safety: SAFETY_SCHEMA,
    exposure: strictObject({
      windTolerance: enumOf('sheltered_only', 'average', 'exposure_tolerant'),
      saltTolerance: bool,
    }),
    container: CONTAINER_SCHEMA,
    hardiness: HARDINESS_FULL_SCHEMA,
    flowering: strictObject(
      {
        seasons: seasonArray,
        colors: strArray,
        fragrant: bool,
      },
      true,
    ),
    pruning: strictObject(
      {
        seasons: seasonArray,
        note: str,
      },
      true,
    ),
    plantingSeasons: seasonArray,
    edible: strictObject(
      {
        parts: strArray,
        harvestSeasons: seasonArray,
      },
      true,
    ),
    wildlifeValue: enumArray('pollinators', 'birds', 'butterflies'),
    companionNotes: nullableStr,
    commonProblems: strArray,
  }),
});

// ─────────────────── F5 — interpret free-text location ───────────────────────

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
const HUMIDITY_LEVELS = ['dry', 'average', 'humid'] as const;
const WIND = ['sheltered', 'normal', 'windy'] as const;

/**
 * The model's view of LocalConditions. Every field is present and nullable
 * (strict mode has no optional keys), and the normalizer converts this into the
 * clean optional-field TS shape.
 */
const INTERPRETED_CONDITIONS_SCHEMA = strictObject(
  {
    regionName: nullableStr,
    hemisphere: nullableEnumOf('northern', 'southern'),
    indoor: strictObject(
      {
        humidityLevel: nullableEnumOf(...HUMIDITY_LEVELS),
        humidityPercent: nullableNum,
        temperatureRegime: nullableEnumOf('heated', 'cool', 'unheated'),
      },
      true,
    ),
    outdoor: strictObject(
      {
        climateZoneSystem: nullableEnumOf('USDA', 'RHS', 'other'),
        climateZone: nullableStr,
        winterMinC: nullableNum,
        summerMaxC: nullableNum,
        windExposure: nullableEnumOf(...WIND),
        soilTexture: nullableEnumOf(...SOIL_TEXTURES),
        soilPh: nullableEnumOf('acidic', 'neutral', 'alkaline', 'unknown'),
        drainage: nullableEnumOf(...DRAINAGE),
        floodsSeasonally: nullableBool,
        coastal: nullableBool,
      },
      true,
    ),
  },
  true,
);

/** The model's view of SuggestPlacement, same nullable-everything treatment. */
const INTERPRETED_PLACEMENT_SCHEMA = strictObject(
  {
    indoor: strictObject(
      {
        windowDistance: nullableEnumOf('windowsill', 'within_1m', '1_to_3m', 'over_3m'),
        directSunHours: nullableNum,
        windowDirection: nullableEnumOf(...COMPASS),
        humidityLevel: nullableEnumOf(...HUMIDITY_LEVELS),
        humidityPercent: nullableNum,
        temperatureRegimeOverride: nullableEnumOf('heated', 'cool', 'unheated'),
      },
      true,
    ),
    outdoor: strictObject(
      {
        directSunHours: nullableNum,
        sunDirection: nullableEnumOf(...COMPASS),
        windOverride: nullableEnumOf(...WIND),
        temperatureOffsetDirection: nullableEnumOf('warmer', 'colder'),
        temperatureOffsetC: nullableNum,
        availableWidthCm: nullableNum,
        availableHeightCm: nullableNum,
      },
      true,
    ),
  },
  true,
);

// `localized` is stamped server-side, not asked of the model: it records where
// the text came from, which the model cannot know.
const REFINEMENT_QUESTION_SCHEMA = strictObject({
  id: str,
  question: str,
  why: nullableStr,
  answerType: enumOf('text', 'single_choice', 'number'),
  options: arrayOf(strictObject({ value: str, label: str })),
  targetField: str,
});

export const INTERPRET_LOCATION_SCHEMA: Schema = strictObject({
  outcome: enumOf('resolved', 'needs_refinement'),
  setting: nullableEnumOf('indoor', 'outdoor'),
  confidence: enumOf('high', 'medium', 'low'),
  interpretation: str,
  assumptions: strArray,
  conditions: INTERPRETED_CONDITIONS_SCHEMA,
  placement: INTERPRETED_PLACEMENT_SCHEMA,
  questions: arrayOf(REFINEMENT_QUESTION_SCHEMA),
});

// ─────────────────────────────── Care plan ───────────────────────────────────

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

// ─────────────────────────── Transcription (F6) ──────────────────────────────

/**
 * Stage 2 of /v2/ai/transcribe: a REWRITE of the speech-to-text output, never a
 * generation. The schema is shaped to make invention awkward:
 *
 *   - `corrections` forces every change to be named as a from → to pair, so a
 *     rewritten sentence has to be justified word by word (they are logged, not
 *     returned — they exist to make prompt drift visible in the logs);
 *   - `usable` is how the model rejects noise, instead of inventing a plausible
 *     sentence to fill the field;
 *   - `guidance` is the only string the model may author freely, and it is UI
 *     copy about the recording, never words attributed to the user.
 */
export const TRANSCRIBE_NORMALIZE_SCHEMA: Schema = strictObject({
  transcript: nullableStr,
  usable: bool,
  guidance: nullableStr,
  corrections: arrayOf(strictObject({ from: str, to: str })),
});
