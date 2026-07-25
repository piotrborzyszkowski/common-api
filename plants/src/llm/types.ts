/**
 * Domain types for the plants AI endpoints (/v2/ai/*).
 *
 * These mirror the mobile app's models field-for-field (see the handoff spec)
 * so responses drop into the client's data layer with no translation. Keep
 * field names and enum values exact.
 *
 * v3 (see docs/AI_V3_DESIGN.md) adds two things on top of the original shape:
 *   - a `conditions` / `placement` / `constraints` request vocabulary so the
 *     model reasons about the user's ACTUAL indoor/outdoor situation;
 *   - a structured `care` block per candidate so the client can drive
 *     reminders and icons from enums instead of parsing prose.
 * The v2 prose fields are retained so existing clients keep working; they are
 * summaries of the same care data.
 */

// ──────────────────────── Local conditions (request) ────────────────────────

export type Setting = 'indoor' | 'outdoor';
export type HumidityLevel = 'dry' | 'average' | 'humid';
export type WindExposure = 'sheltered' | 'normal' | 'windy';
export type ClimateZoneSystem = 'USDA' | 'RHS' | 'other';
export type Compass = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';
export type Hemisphere = 'northern' | 'southern';

/** Coarse level is always present; percent only when the user has a hygrometer. */
export interface HumidityReading {
  level: HumidityLevel; // dry <40%, average 40-60%, humid >60%
  percent?: number; // 0-100
}

export interface ClimateZone {
  system: ClimateZoneSystem;
  zone: string; // e.g. "7b" (USDA), "H4" (RHS)
}

export interface IndoorConditions {
  humidity: HumidityReading;
}

export interface OutdoorConditions {
  climateZone: ClimateZone;
  /** Tri-state: "sheltered" is real signal, not just the absence of wind. */
  windExposure: WindExposure;
}

/** The house/garden in general — shared by identify and suggest. */
export interface LocalConditions {
  setting: Setting;
  indoor?: IndoorConditions; // required iff setting === 'indoor'
  outdoor?: OutdoorConditions; // required iff setting === 'outdoor'
  hemisphere?: Hemisphere; // drives seasonal phrasing; defaults to northern
}

// ──────────────────── Placement + constraints (suggest only) ────────────────

export type WindowDistance = 'windowsill' | 'within_1m' | '1_to_3m' | 'over_3m';

export interface IndoorPlacement {
  windowDistance: WindowDistance;
  windowDirection?: Compass;
  directSunHours: number; // 0-12, what the spot actually gets
  humidityOverride?: HumidityReading; // e.g. bathroom vs rest of house
}

export interface TemperatureOffset {
  direction: 'warmer' | 'colder';
  approxC?: number; // 1-15 when the user can estimate
}

export interface OutdoorPlacement {
  directSunHours: number; // 0-16
  sunDirection: Compass; // aspect the spot faces
  windOverride?: WindExposure;
  /** Microclimate vs the stated zone: courtyard traps heat, frost pocket runs cold. */
  temperatureOffset?: TemperatureOffset;
}

/** Micro-conditions of the exact spot, layered over LocalConditions. */
export interface SuggestPlacement {
  indoor?: IndoorPlacement;
  outdoor?: OutdoorPlacement;
}

export type PlantPurpose =
  | 'ornamental_foliage'
  | 'flowering'
  | 'edible'
  | 'fragrant'
  | 'screening';

/**
 * Structured wishes. Free-text `textNote` stays primary; these make matchScore
 * calibration honest and let the server hard-filter violators.
 * Hard filters (enforced server-side): petSafeRequired, potOnly,
 * mustSurviveWinterOutdoors. Everything else shapes matchScore only.
 */
export interface SuggestConstraints {
  maxHeightCm?: number;
  petSafeRequired?: boolean;
  effort?: 'low' | 'medium' | 'any';
  purpose?: PlantPurpose[];
  mustSurviveWinterOutdoors?: boolean;
  potOnly?: boolean;
}

// ──────────────────────── Structured care (response) ────────────────────────

export type WateringNeed = 'low' | 'moderate' | 'high';
export type WateringPatternType = 'EVERY_N_DAYS' | 'TIMES_PER_WEEK';
export type WateringAmount = 'light' | 'moderate' | 'thorough';
export type WateringMethod =
  | 'top'
  | 'bottom'
  | 'soak_and_dry'
  | 'keep_evenly_moist'
  | 'misting_only';

/**
 * Shaped to convert 1:1 into a care-plan reminder without a second LLM call.
 * Same cadence-safety concern as CarePlanReminder below: the client advances a
 * date cursor by the interval, so a non-positive step freezes the app. The
 * server clamps after parsing — see normalizeWatering in services/aiService.
 */
export interface WateringSpec {
  need: WateringNeed; // drives the water-drop icon (1/2/3 drops)
  patternType: WateringPatternType; // growing-season cadence
  everyNDays: number | null; // 1-60 when EVERY_N_DAYS; null otherwise
  timesPerWeek: number | null; // 1-7 when TIMES_PER_WEEK; null otherwise
  /** Dormant-season multiplier on the INTERVAL: 1 = unchanged, 2 = half as often, 0 = stop. */
  winterFactor: number; // 0-4
  amount: WateringAmount;
  method: WateringMethod;
  checkBeforeWatering: string; // localized: "let top 2-3 cm dry out first"
}

export type SunCategory =
  | 'full_sun'
  | 'partial_sun'
  | 'bright_indirect'
  | 'partial_shade'
  | 'full_shade';

export interface SunExposureSpec {
  category: SunCategory; // drives the sun icon
  minDirectHours: number; // 0-24
  maxDirectHours: number | null; // null = no upper bound
  toleratesMiddaySun: boolean; // scorch risk for south windows / open beds
}

export type SoilMedium =
  | 'loam'
  | 'sandy'
  | 'clay'
  | 'chalky'
  | 'silty'
  | 'peat'
  | 'standard_potting_mix'
  | 'cactus_mix'
  | 'orchid_bark'
  | 'ericaceous';

export type SoilDrainage =
  | 'tolerates_wet'
  | 'moderate'
  | 'well_drained'
  | 'very_well_drained';

export interface SoilSpec {
  types: SoilMedium[]; // acceptable media, best first
  drainage: SoilDrainage;
  phMin: number; // 0-14
  phMax: number; // 0-14
  phDescriptor: string; // localized, e.g. "slightly acidic"
  amendment: string | null; // localized tip, e.g. "mix in 30% perlite"
}

export type HumidityBoost =
  | 'none'
  | 'occasional_misting'
  | 'pebble_tray'
  | 'humidifier';

export interface HumiditySpec {
  preferred: HumidityLevel; // same scale as the request
  toleratesDryAir: boolean;
  boost: HumidityBoost | null; // null outdoors
}

export interface TemperatureSpec {
  idealMinC: number;
  idealMaxC: number;
  /** Absolute survival floor — powers "bring it in tonight" warnings. */
  survivalMinC: number;
}

export interface ToxicitySpec {
  toxicToCats: boolean;
  toxicToDogs: boolean;
  toxicToHumans: boolean; // ingestion/skin, kid-relevant
  notes: string | null; // localized; only when a flag is true
}

export type CoverMethod = 'mulch' | 'fleece_wrap' | 'move_to_sheltered_spot';
export type OverwinteringLight = 'dark_ok' | 'bright';

export interface OverwinteringSpec {
  minTempC: number;
  maxTempC: number;
  light: OverwinteringLight;
  notes: string; // localized: watering during storage etc.
}

/**
 * Outdoor only (null indoors). Encodes the full decision tree:
 *   survives → needsCover (+ coverMethod)
 *   !survives → canOverwinterIndoors (+ overwintering)
 * The branch consistency is repaired server-side, never trusted from the model.
 */
export interface WinterSpec {
  /** Judged against the USER'S stated zone, not generic hardiness. */
  survivesWinterOutdoors: boolean;
  hardyToZone: string | null; // in the user's zone system, e.g. "6a" / "H5"
  needsCover: boolean | null; // set iff survivesWinterOutdoors
  coverMethod: CoverMethod | null; // set iff needsCover
  canOverwinterIndoors: boolean | null; // set iff !survivesWinterOutdoors
  overwintering: OverwinteringSpec | null; // set iff canOverwinterIndoors
  /** True when the user's zone is within ~1 zone of the limit — "protect to be safe". */
  borderline: boolean;
}

export interface MinPotSpec {
  diameterCm: number; // 5-200
  depthCm: number; // 5-200
  volumeL: number | null; // convenience, when meaningful
}

/** Outdoor only (null indoors). */
export interface ContainerSpec {
  potSuitable: boolean;
  minPot: MinPotSpec | null; // set iff potSuitable
  frostProofPotNeeded: boolean | null; // set iff potSuitable — pots freeze through
  notes: string | null; // localized, e.g. "repot every 2 years"
}

export interface CandidateCare {
  watering: WateringSpec;
  sun: SunExposureSpec;
  soil: SoilSpec;
  humidity: HumiditySpec; // matters indoors; harmless outdoors
  temperature: TemperatureSpec;
  toxicity: ToxicitySpec;
  winter: WinterSpec | null; // null iff setting !== 'outdoor'
  container: ContainerSpec | null; // null iff setting !== 'outdoor'
}

// ──────────────────────────── Candidates ────────────────────────────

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

export interface PlantAISuggestionV3 extends PlantAISuggestion {
  /** Structured care. Null only if the provider omitted it entirely (never under strict outputs). */
  care: CandidateCare | null;
  /** Identify only: what extra photo/detail would raise confidence. Null when confident. */
  disambiguation: string | null;
}

export interface CandidatesResponseV3 {
  schemaVersion: 3;
  candidates: PlantAISuggestionV3[];
}

// ──────────────────────────── Care plan (F3) ────────────────────────────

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

// ──────────────────────────── Request inputs ────────────────────────────

export interface IdentifyPlantInput {
  photoBase64?: string;
  mediaType?: string;
  textNote?: string;
  voiceTranscript?: string;
  areaName?: string;
  areaDescription?: string;
  climateContext?: string;
  conditions?: LocalConditions;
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
  conditions?: LocalConditions;
  placement?: SuggestPlacement;
  constraints?: SuggestConstraints;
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
