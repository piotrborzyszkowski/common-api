/**
 * Domain types for the plants AI endpoints (/v2/ai/*) — contract v4.
 *
 * Field names and enum values are the client contract; keep them exact.
 * See docs/AI_API.md for the client-facing description and
 * docs/AI_V4_DESIGN.md for why the shape is what it is.
 *
 * v4 structure, in one paragraph: identify and suggest return a LEAN list of
 * candidates (enough to render a card and apply every filter), and a separate
 * plant-profile call returns the FULL care data for one chosen plant. That split
 * exists because a full profile x 10 candidates overflows the output-token
 * budget — which under strict structured outputs is a parse failure, not a
 * partial answer — and because it lets profiles be cached per
 * (botanicalName, setting, zone) instead of regenerated per user.
 *
 * Two invariants the server enforces so clients never have to:
 *   - exactly one of `certainty` / `match` is non-null on a candidate;
 *   - conditional blocks are null unless their precondition holds
 *     (hardiness needs outdoor + perennial, indoor light needs indoor, ...).
 */

// ════════════════════════════ Shared vocabulary ════════════════════════════

export type Setting = 'indoor' | 'outdoor';
export type Hemisphere = 'northern' | 'southern';
export type Season = 'spring' | 'summer' | 'autumn' | 'winter';
export type Compass = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

export type HumidityLevel = 'dry' | 'average' | 'humid';
export type WindExposure = 'sheltered' | 'normal' | 'windy';
export type ClimateZoneSystem = 'USDA' | 'RHS' | 'other';

/**
 * Garden soil texture — a property of the ground, five values the consumer can
 * actually identify. Deliberately excludes `silty` (RHS lists it, but nobody
 * reliably distinguishes silt from loam by hand) and deliberately excludes
 * bagged potting mixes, which are a different axis entirely — see PottingMix.
 */
export type SoilTexture = 'sandy' | 'loam' | 'clay' | 'chalky' | 'peaty';

/** Bagged growing medium for containers. Orthogonal to SoilTexture. */
export type PottingMix = 'standard' | 'ericaceous' | 'cactus_succulent' | 'orchid_bark';

/**
 * How fast water leaves the soil. Orthogonal to SoilMoisture — the standard
 * label phrase "moist but well-drained" only parses because they are separate
 * axes.
 */
export type Drainage = 'free_draining' | 'average' | 'slow' | 'waterlogged';

/** How much water the soil holds / is present. Orthogonal to Drainage. */
export type SoilMoisture = 'dry' | 'average' | 'moist' | 'wet';

/**
 * pH as three bands rather than a raw number: the actionable question is "will
 * this survive in my soil", and almost nobody has tested to a decimal.
 * `phTolerated === ['acidic']` is the ericaceous case (rhododendron, azalea,
 * camellia, blueberry) — the one pH fact worth a hard filter, because those die
 * of lime-induced chlorosis rather than merely sulking.
 * Alkaline-preferring plants are real (calcicoles: lilac, clematis, lavender,
 * dianthus, buddleja, most alpines), so this is not a two-value axis.
 */
export type PhBand = 'acidic' | 'neutral' | 'alkaline';

/** Growth form, as nurseries categorise. Lifecycle is a separate axis. */
export type PlantType =
  | 'tree'
  | 'conifer'
  | 'shrub'
  | 'climber'
  | 'perennial' // herbaceous perennial; see Lifecycle to disambiguate
  | 'bulb'
  | 'grass'
  | 'fern'
  | 'succulent'
  | 'cactus'
  | 'herb'
  | 'vegetable'
  | 'fruit'
  | 'aquatic';

/**
 * Lifespan. Orthogonal to PlantType on purpose: a vegetable may be annual
 * (lettuce) or perennial (asparagus).
 *
 * Load-bearing for correctness — winter hardiness is meaningless for an annual,
 * which dies at frost by design. `hardiness` is null unless this is 'perennial'.
 */
export type Lifecycle = 'annual' | 'biennial' | 'perennial';

export type FoliageRetention = 'evergreen' | 'semi_evergreen' | 'deciduous';
export type GrowthRate = 'slow' | 'moderate' | 'fast';

/** Vigour is separate from speed: "fast" is desirable, "runner" needs a barrier. */
export type SpreadHabit = 'clumping' | 'spreading' | 'runner';

export type Difficulty = 'Easy' | 'Moderate' | 'Hard';

// Light is two different scales. "bright indirect" is meaningless outdoors and
// "full sun" behind glass is not full sun, so they are separate fields with the
// irrelevant one nulled — the same conditional-null pattern used elsewhere.
export type OutdoorSun = 'full_sun' | 'partial_sun' | 'partial_shade' | 'full_shade';
export type IndoorLight = 'bright_indirect' | 'medium_light' | 'low_light';

export type WateringNeed = 'low' | 'moderate' | 'high';
export type WateringPatternType = 'EVERY_N_DAYS' | 'TIMES_PER_WEEK';
export type WateringAmount = 'light' | 'moderate' | 'thorough';
export type WateringMethod =
  | 'top'
  | 'bottom'
  | 'soak_and_dry'
  | 'keep_evenly_moist'
  | 'misting_only';

export type WaterloggingTolerance = 'none' | 'occasional' | 'tolerant';
export type WindTolerance = 'sheltered_only' | 'average' | 'exposure_tolerant';
export type HumidityBoost = 'none' | 'occasional_misting' | 'pebble_tray' | 'humidifier';
export type CoverMethod = 'mulch' | 'fleece_wrap' | 'move_to_sheltered_spot';
export type OverwinteringLight = 'dark_ok' | 'bright';
export type WildlifeValue = 'pollinators' | 'birds' | 'butterflies';

// ════════════════════════════ Request: conditions ════════════════════════════

export interface HumidityReading {
  level: HumidityLevel; // dry <40%, average 40-60%, humid >60%
  percent?: number; // 0-100, only when the user has a hygrometer
}

export interface ClimateZone {
  system: ClimateZoneSystem;
  zone: string; // "7b" (USDA), "H4" (RHS)
}

/**
 * Rough indoor temperature regime. Indoor temperature is artificial, but not
 * always *warm*: `unheated` covers conservatories, porches and garages, where
 * winter cold genuinely matters despite being indoors.
 */
export type IndoorTemperatureRegime = 'heated' | 'cool' | 'unheated';

export interface IndoorConditions {
  humidity: HumidityReading;
  temperatureRegime?: IndoorTemperatureRegime;
}

export interface OutdoorConditions {
  climateZone: ClimateZone;
  windExposure: WindExposure;
  /** All optional — most users know some of these, none are required. */
  soilTexture?: SoilTexture;
  soilPh?: PhBand | 'unknown';
  drainage?: Drainage;
  /** Occasional flooding is not the same as permanent bog: many plants survive
   *  winter waterlogging but rot if it is wet in summer. */
  floodsSeasonally?: boolean;
  coastal?: boolean; // salt spray — a standard nursery category
  /**
   * Typical annual extreme minimum in °C — the same quantity USDA zones encode,
   * so the two are interconvertible. Kept alongside `climateZone` because zone
   * systems are US/UK-centric and a gardener in Poland knows their winter
   * minimum but not their USDA zone.
   */
  winterMinC?: number;
  /** Typical summer daytime maximum in °C. */
  summerMaxC?: number;
}

/** The house or garden in general. Optional, but the biggest quality lever. */
export interface LocalConditions {
  setting: Setting;
  indoor?: IndoorConditions; // required iff setting === 'indoor'
  outdoor?: OutdoorConditions; // required iff setting === 'outdoor'
  hemisphere?: Hemisphere; // defaults to northern
  /**
   * The region the user named, e.g. "Kaszuby, northern Poland" or "coastal
   * California". Passed verbatim to every later call, because a named region
   * carries rainfall pattern, humidity, season timing and local pest context
   * that a zone number cannot.
   */
  regionName?: string;
}

// ═══════════════════ Request: placement + constraints (suggest) ═══════════════

export type WindowDistance = 'windowsill' | 'within_1m' | '1_to_3m' | 'over_3m';

export interface IndoorPlacement {
  windowDistance: WindowDistance;
  directSunHours: number; // 0-24
  /**
   * The direction the window faces — the way you look when you look out of it.
   * The indoor equivalent of `OutdoorPlacement.sunDirection`, and unambiguous in
   * a way an open garden spot is not: a window has exactly one facing.
   */
  windowDirection?: Compass;
  humidityOverride?: HumidityReading;
  /**
   * Overrides the home's regime for this spot — an unheated conservatory or porch
   * inside an otherwise heated home. Without this, a cold room could only be
   * expressed as a whole separate general profile.
   */
  temperatureRegimeOverride?: IndoorTemperatureRegime;
}

export interface TemperatureOffset {
  direction: 'warmer' | 'colder';
  approxC?: number; // 0-30
}

export interface OutdoorPlacement {
  directSunHours: number; // 0-24
  /**
   * The direction the spot is **open** to — the side the sun can actually reach
   * it from, once whatever stands behind it (house, wall, fence, hedge) is
   * accounted for. A terrace on the south side of a house is `S`; the same
   * terrace moved to the north side of the same house is `N`.
   *
   * Deliberately not "the direction a person standing there faces" — they can
   * turn around, and the answer must not change. Also not "where the sun is",
   * asked plainly: in the northern hemisphere that is due south from every spot,
   * shaded or not, so it carries no information.
   *
   * Optional because plenty of users don't know it, and `directSunHours` already
   * carries most of the signal — but it materially improves recommendations when
   * known: N-facing 2 h is not S-facing 2 h, since the north spot's two hours are
   * weak early and late sun while the south spot's include fierce midday sun.
   */
  sunDirection?: Compass;
  windOverride?: WindExposure;
  temperatureOffset?: TemperatureOffset;
  /** Available footprint, when the user knows it — enables a real space check. */
  availableWidthCm?: number;
  availableHeightCm?: number;
}

/** Micro-conditions of one spot, layered over LocalConditions. */
export interface SuggestPlacement {
  indoor?: IndoorPlacement;
  outdoor?: OutdoorPlacement;
}

export type PlantPurpose =
  | 'ornamental_foliage'
  | 'flowering'
  | 'edible'
  | 'fragrant'
  | 'screening'
  | 'ground_cover';

/**
 * Hard filters are enforced server-side by dropping violators; preferences only
 * shape the score. maxHeightCm/maxSpreadCm became enforceable in v4 because
 * size is now structured — in v3 they could only be hints.
 */
export interface SuggestConstraints {
  // Hard filters
  petSafeRequired?: boolean;
  childSafeRequired?: boolean; // excludes toxic-to-humans and thorny
  potOnly?: boolean;
  mustSurviveWinterOutdoors?: boolean;
  evergreenRequired?: boolean;
  maxHeightCm?: number;
  maxSpreadCm?: number;
  excludeRunners?: boolean; // no mint/bamboo-style invasives
  // Preferences
  effort?: 'low' | 'medium' | 'any';
  purpose?: PlantPurpose[];
  preferredPlantTypes?: PlantType[];
}

// ════════════════════════════ Response: identity ════════════════════════════

/**
 * Taxonomy is what makes near-duplicates detectable. "Ice plant", "pigface" and
 * "noon flower" are all sold as the same succulent groundcover across
 * Carpobrotus / Delosperma / Lampranthus — deduping on common name alone cannot
 * catch that, and genus alone cannot either, hence `family`.
 *
 * Regional synonyms belong in `alsoKnownAs` on ONE candidate, never as separate
 * candidates.
 */
export interface PlantIdentity {
  commonName: string; // primary display name
  alsoKnownAs: string[]; // regional/alternative names folded in
  botanicalName: string; // binomial, e.g. "Carpobrotus edulis"
  genus: string; // "Carpobrotus"
  family: string; // "Aizoaceae"
  cultivar: string | null; // "'Hidcote'"
}

/** Identify only: how sure the model is that this IS the photographed plant. */
export interface Certainty {
  score: number; // 0-100 integer
  band: 'very_high' | 'high' | 'medium'; // nothing below medium is returned
}

/** Suggest only: how well this plant suits the described location and wishes. */
export interface Match {
  score: number; // 0-100 integer
  band: 'excellent' | 'good' | 'fair';
}

// ════════════════════════════ Response: care specs ═══════════════════════════

export interface SizeSpec {
  matureHeightCm: { min: number; max: number };
  matureSpreadCm: { min: number; max: number };
  /** True for plants with no natural spread limit (Carpobrotus, mint, running
   *  bamboo). Without this the model is forced to invent a fake maximum. */
  spreadIndefinite: boolean;
  yearsToMature: number | null;
  /** Climbers: height is whatever support you provide, not an intrinsic value. */
  supportRequired: boolean;
  plantingSpacingCm: number | null; // how many to buy for a border
}

export interface SunSpec {
  outdoor: OutdoorSun | null; // null indoors
  indoor: IndoorLight | null; // null outdoors
  /** The matching value — placement reports hours too, and hours-to-hours
   *  comparison is precise where enum-to-enum is lossy. */
  minDirectHours: number; // 0-24
  maxDirectHours: number | null; // null = no upper bound
  toleratesMiddaySun: boolean;
  note: string | null; // "min 6 h/day for good flowering"
}

/** The subset of soil facts needed to render a card and filter a list. */
export interface SoilSummary {
  texturesTolerated: SoilTexture[];
  drainageTolerated: Drainage[];
  phTolerated: PhBand[];
  phPreferred: PhBand;
}

export interface SoilSpec extends SoilSummary {
  moisturePreferred: SoilMoisture;
  waterloggingTolerance: WaterloggingTolerance; // 'tolerant' = bog/marginal plant
  phRange: { min: number; max: number } | null; // display only
  pottingMix: PottingMix | null;
  amendment: string | null; // "mix in 30% grit"
}

export interface WateringSpec {
  need: WateringNeed; // drives the drop icon; coarse filter
  patternType: WateringPatternType;
  everyNDays: number | null; // 1-60, set iff EVERY_N_DAYS
  timesPerWeek: number | null; // 1-7,  set iff TIMES_PER_WEEK
  /** Dormant-season multiplier on the INTERVAL: 1 unchanged, 2 half as often,
   *  0 = stop watering entirely. Handle 0 as "suspend the reminder". */
  winterFactor: number; // 0-4
  amount: WateringAmount;
  method: WateringMethod;
  checkBeforeWatering: string;
  /** Newly planted things need far more water than established ones. */
  establishmentWeeks: number | null;
  /** True for most established outdoor shrubs/trees in temperate climates —
   *  suppresses pointless watering reminders. */
  rainfallSufficientWhenEstablished: boolean;
}

export interface HumiditySpec {
  preferred: HumidityLevel;
  toleratesDryAir: boolean;
  boost: HumidityBoost | null; // null outdoors
}

export interface TemperatureSpec {
  idealMinC: number;
  idealMaxC: number;
  survivalMinC: number; // absolute damage floor — powers frost warnings
}

/** Toxicity and physical hazards together: both are "is this safe near my
 *  kids/pets" questions and are always asked as one. */
export interface SafetySpec {
  toxicToCats: boolean;
  toxicToDogs: boolean;
  toxicToHumans: boolean;
  thorny: boolean; // roses, berberis, cacti
  notes: string | null; // non-null only when some flag is true
}

export interface OverwinteringSpec {
  minTempC: number;
  maxTempC: number;
  light: OverwinteringLight;
  notes: string;
}

/** Card-level hardiness: enough for a badge and the winter hard filter. */
export interface HardinessSummary {
  survivesWinterOutdoors: boolean; // judged against the USER'S zone
  hardyToZone: string | null; // in the user's zone system
  borderline: boolean; // within ~1 zone of the limit
}

/**
 * Full hardiness. Branches are mutually exclusive and server-enforced:
 *   survives      → needsCover (+ coverMethod)
 *   !survives     → canOverwinterIndoors (+ overwintering)
 * Null (not false) when unknown — the server refuses to guess a hardiness
 * verdict, because a wrong one kills the plant.
 */
export interface HardinessSpec extends HardinessSummary {
  needsCover: boolean | null;
  coverMethod: CoverMethod | null;
  canOverwinterIndoors: boolean | null;
  overwintering: OverwinteringSpec | null;
}

export interface MinPotSpec {
  diameterCm: number; // 5-200
  depthCm: number; // 5-200
  volumeL: number | null;
}

/**
 * Present for indoor plants too — every houseplant is in a pot, so pot sizing is
 * more relevant indoors, not less. Only frostProofPotNeeded is outdoor-specific.
 */
export interface ContainerSpec {
  potSuitable: boolean;
  minPot: MinPotSpec | null; // set iff potSuitable
  frostProofPotNeeded: boolean | null; // outdoor only — pots freeze through
  repotEveryYears: number | null;
  notes: string | null;
}

/** Plant-side counterpart to the area's windExposure/coastal, so they can match. */
export interface ExposureSpec {
  windTolerance: WindTolerance;
  saltTolerance: boolean;
}

/** Hemisphere-neutral seasons rather than months, so nothing needs shifting. */
export interface FloweringSpec {
  seasons: Season[];
  colors: string[];
  fragrant: boolean;
}

export interface PruningSpec {
  seasons: Season[];
  note: string;
}

export interface EdibleSpec {
  parts: string[]; // "leaves", "fruit", "root"
  harvestSeasons: Season[];
}

// ════════════════════════ Response: candidate (lean) ═════════════════════════

/**
 * One row in an identify or suggest result. Every field here is either drawn on
 * the card or required by a filter — anything else lives in PlantProfile.
 */
export interface CandidateSummary {
  identity: PlantIdentity;
  /** Exactly one of these is non-null: certainty for identify, match for suggest. */
  certainty: Certainty | null;
  match: Match | null;
  headline: string; // one line: what it is / why it suits
  difficulty: Difficulty;
  plantType: PlantType;
  lifecycle: Lifecycle;
  foliageRetention: FoliageRetention;
  growthRate: GrowthRate;
  /** In the summary because `excludeRunners` is a hard filter. */
  spreadHabit: SpreadHabit;
  size: SizeSpec;
  sun: SunSpec;
  soil: SoilSummary;
  wateringNeed: WateringNeed;
  safety: SafetySpec;
  /** Null unless setting is outdoor AND lifecycle is perennial. */
  hardiness: HardinessSummary | null;
  potSuitable: boolean;
  /** Identify only: the one extra photo/detail that would raise certainty. */
  disambiguation: string | null;
}

// ════════════════════════ Response: profile (full) ═══════════════════════════

/** Everything known about one plant in one location. Cacheable per
 *  (botanicalName, setting, zone) — species care is not user-specific. */
export interface PlantProfile {
  identity: PlantIdentity;
  summary: string; // 2-4 sentences of orientation
  difficulty: Difficulty;
  plantType: PlantType;
  lifecycle: Lifecycle;
  foliageRetention: FoliageRetention;
  growthRate: GrowthRate;
  spreadHabit: SpreadHabit;
  size: SizeSpec;
  sun: SunSpec;
  soil: SoilSpec;
  watering: WateringSpec;
  humidity: HumiditySpec;
  temperature: TemperatureSpec;
  safety: SafetySpec;
  exposure: ExposureSpec;
  container: ContainerSpec;
  hardiness: HardinessSpec | null; // outdoor + perennial only
  flowering: FloweringSpec | null; // null for non-flowering / foliage plants
  pruning: PruningSpec | null;
  plantingSeasons: Season[]; // "plant in autumn" — feeds reminders
  edible: EdibleSpec | null;
  wildlifeValue: WildlifeValue[];
  companionNotes: string | null;
  commonProblems: string[]; // "aphids", "powdery mildew in humid summers"
}

// ════════════════════════════ Response envelopes ═════════════════════════════

/**
 * `uncertain` replaces v3's matchScore-0 "Unknown" placeholder: when nothing
 * clears the medium certainty floor, say so and ask for a better photo rather
 * than presenting five wrong guesses as answers.
 */
export type IdentifyOutcome = 'identified' | 'uncertain' | 'no_plant_detected';
export type SuggestOutcome = 'ok' | 'no_matches';

export interface IdentifyResponse {
  schemaVersion: 4;
  outcome: IdentifyOutcome;
  candidates: CandidateSummary[]; // empty unless outcome === 'identified'
  guidance: string | null; // what would help, when not identified
}

export interface SuggestResponse {
  schemaVersion: 4;
  outcome: SuggestOutcome;
  candidates: CandidateSummary[]; // may be empty when constraints are unsatisfiable
  guidance: string | null;
}

export interface PlantProfileResponse {
  schemaVersion: 4;
  profile: PlantProfile;
}

// ═══════════════════ F5 — interpret free-text location ═══════════════════════

/**
 * Which layer the description is about.
 *   'general' — the whole home or garden. Produces LocalConditions.
 *   'area'    — one spot inside it, described as the DIFFERENCE from the general
 *               ("shady, less wind than the rest"). Produces SuggestPlacement.
 */
export type LocationScope = 'general' | 'area';

export type AnswerType = 'text' | 'single_choice' | 'number';

export interface RefinementOption {
  value: string; // the machine value to send back
  label: string; // localized display text
}

/**
 * A follow-up question, asked only when a REQUIRED field could not be derived.
 * Deliberately few: an onboarding flow that interrogates the user is worse than
 * one that makes a stated assumption.
 */
export interface RefinementQuestion {
  id: string; // stable key; echoed back in ConditionAnswer.questionId
  question: string; // written in the requested locale when `localized` is true
  why: string | null; // ditto; why it matters, for a UI hint
  answerType: AnswerType;
  options: RefinementOption[]; // empty unless answerType is 'single_choice'
  /** Dotted path this resolves, e.g. "conditions.outdoor.climateZone". */
  targetField: string;
  /**
   * False when the server synthesized this question because the model returned
   * none — that fallback text is English regardless of `locale`. Clients that
   * support several languages should substitute their own copy keyed on
   * `targetField` whenever this is false.
   */
  localized: boolean;
}

/** An answer to a previously returned RefinementQuestion. */
export interface ConditionAnswer {
  questionId: string;
  answer: string;
}

/**
 * `resolved` means the structured result is complete enough to use in later
 * calls — verified against the same validator the API uses on input, not merely
 * asserted by the model.
 */
export type InterpretOutcome = 'resolved' | 'needs_refinement';

export interface InterpretLocationResponse {
  schemaVersion: 4;
  outcome: InterpretOutcome;
  /** Populated for scope 'general' (and opportunistically for 'area'). */
  conditions: LocalConditions | null;
  /** Populated for scope 'area' (and opportunistically for 'general'). */
  placement: SuggestPlacement | null;
  setting: Setting | null;
  confidence: 'high' | 'medium' | 'low';
  /** Localized plain-language readback, e.g. "Kaszuby, northern Poland — cool
   *  humid continental, USDA 6b, often windy near the Baltic." Show it and let
   *  the user correct it; an inferred climate zone drives hardiness advice. */
  interpretation: string;
  /** Localized: what was guessed rather than stated. */
  assumptions: string[];
  /** Empty when outcome is 'resolved'. At most 3. */
  questions: RefinementQuestion[];
}

export interface InterpretLocationInput {
  description: string;
  scope: LocationScope;
  /** Hint; the model may override it from the description ("sunny windowsill"). */
  setting?: Setting;
  /** For scope 'area': the already-known general conditions, so the model can
   *  express only the difference and inherit the rest. */
  generalConditions?: LocalConditions;
  /** Answers to questions from a previous round. */
  answers?: ConditionAnswer[];
  locale: string;
}

// ════════════════════════════ Care plan (F3) ═════════════════════════════════

export type ReminderCategory =
  | 'pruning'
  | 'fertilizing'
  | 'watering'
  | 'winter_maintenance'
  | 'other';

export type ReminderPatternType = 'EVERY_N_WEEKS' | 'TIMES_PER_WEEK';

/**
 * Maps onto the client's CreateReminderInput (the client injects
 * plant_id/plant_name).
 *
 * CRITICAL cadence rule (data integrity, not cosmetics): the client generates
 * occurrences by advancing a date cursor by the interval, so every_n_weeks = 0
 * or times_per_week > 7 yields a zero-day step and an infinite loop. The server
 * clamps after parsing — see clampCarePlanReminder in services/aiService.
 */
export interface CarePlanReminder {
  category: ReminderCategory;
  short_name: string; // imperative, <= 30 chars
  description: string;
  pattern_type: ReminderPatternType;
  every_n_weeks: number | null; // set when EVERY_N_WEEKS, >= 1
  times_per_week: number | null; // set when TIMES_PER_WEEK, 1-7
  start_month_day: string; // "MM-DD"
  end_month_day: string; // "MM-DD", may wrap year-end
  time_of_day: string; // "HH:MM" 24h, default "09:00"
}

export interface CarePlanResponse {
  plan_summary: string;
  reminders: CarePlanReminder[];
}

// ════════════════════════════ Service inputs ═════════════════════════════════

export interface IdentifyPlantInput {
  photoBase64?: string;
  mediaType?: string;
  textNote?: string;
  voiceTranscript?: string;
  areaDescription?: string;
  climateContext?: string;
  conditions?: LocalConditions;
  locale: string;
}

export interface SuggestPlantsInput {
  photoBase64?: string;
  mediaType?: string;
  areaDescription?: string;
  existingPlants?: string[];
  textNote?: string;
  voiceTranscript?: string;
  climateContext?: string;
  conditions?: LocalConditions;
  placement?: SuggestPlacement;
  constraints?: SuggestConstraints;
  locale: string;
}

export interface PlantProfileInput {
  /** Botanical name is strongly preferred — it is what makes the result cacheable. */
  botanicalName?: string;
  commonName?: string;
  cultivar?: string;
  conditions?: LocalConditions;
  placement?: SuggestPlacement;
  climateContext?: string;
  locale: string;
}

export interface CarePlanInput {
  plant: Record<string, unknown>;
  area?: Record<string, unknown> | null;
  existingReminders?: unknown[];
  climateContext?: string;
  conditions?: LocalConditions;
  locale: string;
}

// ═══════════════════════ F6 — transcribe a voice note ════════════════════════

/** Whitelisted containers, after `audio/m4a` has been folded into `audio/mp4`. */
export type AudioMediaType = 'audio/mp4' | 'audio/webm';

/**
 * What the user is doing with the description they are dictating. A hint for the
 * stage-2 rewrite only — 'have' means a plant they own (expect a name), 'want'
 * means a spot and a wish (expect requirements). Never required.
 */
export type TranscribePurpose = 'have' | 'want';

export interface TranscribeAudioInput {
  audio: Buffer;
  mediaType: AudioMediaType;
  /** Server-measured length, in seconds. Not the client's claim. */
  durationSeconds: number;
  purpose?: TranscribePurpose;
  locale: string;
}

/**
 * `transcribed` — speech recognised, `transcript` populated.
 * `no_speech_detected` — silence, or the mic caught nothing.
 * `unintelligible` — there was speech but nothing usable came out of it.
 *
 * The last two are 200s with `guidance`, not errors: the house pattern from
 * /v2/ai/identify, which the client already renders everywhere.
 */
export type TranscribeOutcome = 'transcribed' | 'no_speech_detected' | 'unintelligible';

/** Mirrors the `certainty` shape so the client can reuse its warning UI. */
export interface TranscribeConfidence {
  score: number; // 0-100
  band: 'low' | 'medium' | 'high';
}

export interface TranscribeResponse {
  schemaVersion: 4;
  outcome: TranscribeOutcome;
  /** Cleaned text for the editable field. Null unless outcome is 'transcribed'. */
  transcript: string | null;
  /**
   * Verbatim speech-to-text output, before the rewrite. Returned so a
   * disagreement between the two stages is debuggable rather than invisible.
   */
  rawTranscript: string | null;
  /** Null when the engine reported no usable score. */
  confidence: TranscribeConfidence | null;
  /** Localized and user-facing whenever outcome is not 'transcribed'. */
  guidance: string | null;
  /** The measured length of the clip — what was charged against the allowance. */
  durationSeconds: number;
}

/** Stage-2 model output. `corrections` is logged, never returned. */
export interface TranscribeNormalizeResult {
  transcript: string | null;
  usable: boolean;
  guidance: string | null;
  corrections: Array<{ from: string; to: string }>;
}
