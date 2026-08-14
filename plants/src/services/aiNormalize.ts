/**
 * Post-processing for AI output — contract v4.
 *
 * Split out of aiService so the provider plumbing and the trust boundary are
 * separate concerns: everything here is pure and unit-testable without a
 * provider.
 *
 * The governing principle: **the model is never trusted for anything the client
 * acts on.** Strict structured outputs guarantee the *shape* of the response, so
 * what remains is semantic drift — a band that disagrees with its score, a
 * winter verdict on an annual, a pot size on a plant that cannot be potted, a
 * cadence of zero days. Each of those is repaired in place rather than by
 * retrying: a second (often vision) call is expensive and slow, and the fix is
 * deterministic.
 *
 * Where a value genuinely cannot be repaired it becomes null. "Unknown" is a
 * state the client renders; a fabricated hardiness verdict kills a plant.
 */
import {
  CandidateSummary,
  Certainty,
  ContainerSpec,
  Difficulty,
  EdibleSpec,
  ExposureSpec,
  FloweringSpec,
  FoliageRetention,
  GrowthRate,
  HardinessSpec,
  HardinessSummary,
  HumiditySpec,
  IdentifyOutcome,
  IdentifyResponse,
  InterpretLocationResponse,
  Lifecycle,
  LocalConditions,
  LocationScope,
  Match,
  MinPotSpec,
  OverwinteringSpec,
  PlantIdentity,
  PlantProfile,
  PlantType,
  PruningSpec,
  RefinementQuestion,
  SafetySpec,
  Season,
  Setting,
  SizeSpec,
  SoilSpec,
  SoilSummary,
  SpreadHabit,
  SuggestConstraints,
  SuggestPlacement,
  SuggestOutcome,
  SuggestResponse,
  SunSpec,
  TemperatureSpec,
  TranscribeConfidence,
  TranscribeNormalizeResult,
  TranscribeResponse,
  WateringNeed,
  WateringSpec,
  WildlifeValue,
} from '../llm/types';
import { dedupeCandidates } from '../llm/taxonomy';

// ════════════════════════════ Vocabulary ════════════════════════════

const DIFFICULTIES = ['Easy', 'Moderate', 'Hard'] as const;
const PLANT_TYPES = [
  'tree', 'conifer', 'shrub', 'climber', 'perennial', 'bulb', 'grass',
  'fern', 'succulent', 'cactus', 'herb', 'vegetable', 'fruit', 'aquatic',
] as const;
const LIFECYCLES = ['annual', 'biennial', 'perennial'] as const;
const FOLIAGE = ['evergreen', 'semi_evergreen', 'deciduous'] as const;
const GROWTH_RATES = ['slow', 'moderate', 'fast'] as const;
const SPREAD_HABITS = ['clumping', 'spreading', 'runner'] as const;
const OUTDOOR_SUN = ['full_sun', 'partial_sun', 'partial_shade', 'full_shade'] as const;
const INDOOR_LIGHT = ['bright_indirect', 'medium_light', 'low_light'] as const;
const SOIL_TEXTURES = ['sandy', 'loam', 'clay', 'chalky', 'peaty'] as const;
const DRAINAGE = ['free_draining', 'average', 'slow', 'waterlogged'] as const;
const PH_BANDS = ['acidic', 'neutral', 'alkaline'] as const;
const SOIL_MOISTURE = ['dry', 'average', 'moist', 'wet'] as const;
const WATERLOGGING = ['none', 'occasional', 'tolerant'] as const;
const POTTING_MIXES = ['standard', 'ericaceous', 'cactus_succulent', 'orchid_bark'] as const;
const WATERING_NEEDS = ['low', 'moderate', 'high'] as const;
const WATERING_AMOUNTS = ['light', 'moderate', 'thorough'] as const;
const WATERING_METHODS = [
  'top', 'bottom', 'soak_and_dry', 'keep_evenly_moist', 'misting_only',
] as const;
const HUMIDITY_LEVELS = ['dry', 'average', 'humid'] as const;
const HUMIDITY_BOOSTS = ['none', 'occasional_misting', 'pebble_tray', 'humidifier'] as const;
const COVER_METHODS = ['mulch', 'fleece_wrap', 'move_to_sheltered_spot'] as const;
const OVERWINTERING_LIGHT = ['dark_ok', 'bright'] as const;
const WIND_TOLERANCE = ['sheltered_only', 'average', 'exposure_tolerant'] as const;
const SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const;
const WILDLIFE = ['pollinators', 'birds', 'butterflies'] as const;

/**
 * Certainty below this is not shown at all — five plausible-looking wrong
 * answers are worse than an honest "photograph the leaves".
 */
export const CERTAINTY_FLOOR = 45;

// ════════════════════════════ Primitives ════════════════════════════

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return Math.round(clampNum(v, min, max, fallback));
}

/** Non-negative integer or null — for "unknown duration" style fields. */
function optionalInt(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(max, Math.max(min, v)));
}

function optionalNum(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, v));
}

function pickEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function pickEnumOrNull<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

/** Filters an array to known enum members, de-duplicated, order preserved. */
function pickEnumArray<T extends string>(v: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of v) {
    if (typeof entry !== 'string') continue;
    if (!(allowed as readonly string[]).includes(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry as T);
  }
  return out;
}

/** Non-empty enum array, falling back to a single sensible default. */
function pickEnumArrayOr<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T[] {
  const picked = pickEnumArray(v, allowed);
  return picked.length ? picked : [fallback];
}

function toStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function toStrOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function toStrArray(v: unknown, maxItems = 12): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of v) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed.toLowerCase())) continue;
    seen.add(trimmed.toLowerCase());
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Strict boolean read — anything else is "unknown", not false. */
function toBoolOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function toBool(v: unknown, fallback = false): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function seasonArray(v: unknown): Season[] {
  return pickEnumArray(v, SEASONS);
}

/** Ascending {min,max} pair, clamped, with inverted bounds swapped. */
function normalizeRange(
  raw: unknown,
  min: number,
  max: number,
  fallback: { min: number; max: number },
): { min: number; max: number } {
  const src = isObj(raw) ? raw : {};
  let lo = clampNum(src.min, min, max, fallback.min);
  let hi = clampNum(src.max, min, max, fallback.max);
  if (lo > hi) [lo, hi] = [hi, lo];
  return { min: lo, max: hi };
}

// ════════════════════════════ Scores ════════════════════════════

/**
 * Bands are DERIVED from the score, never taken from the model, so the label and
 * the number can never contradict each other in the response.
 */
function certaintyBand(score: number): Certainty['band'] {
  if (score >= 85) return 'very_high';
  if (score >= 65) return 'high';
  return 'medium';
}

function matchBand(score: number): Match['band'] {
  if (score >= 80) return 'excellent';
  if (score >= 55) return 'good';
  return 'fair';
}

function normalizeCertainty(raw: unknown): Certainty | null {
  if (!isObj(raw)) return null;
  const score = clampInt(raw.score, 0, 100, 0);
  return { score, band: certaintyBand(score) };
}

function normalizeMatch(raw: unknown): Match | null {
  if (!isObj(raw)) return null;
  const score = clampInt(raw.score, 0, 100, 0);
  return { score, band: matchBand(score) };
}

// ════════════════════════════ Identity ════════════════════════════

/**
 * Sentence-cases a display name: "ice plant" -> "Ice plant". Only the first
 * character changes — a full Title Case would mangle names with lowercase
 * particles ("Lily of the valley") and would fight the model's own casing
 * choices for the rest of the string. The model is asked for this casing in
 * the prompt too, but it is enforced here rather than trusted, same as every
 * other display value in this file.
 */
function sentenceCase(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function normalizeIdentity(raw: unknown): PlantIdentity {
  const src = isObj(raw) ? raw : {};
  const commonNameRaw = toStr(src.commonName).trim();
  const botanicalName = toStr(src.botanicalName).trim();

  // Derive the genus from the binomial when the model omitted it — it is the
  // dedupe key, so a blank genus quietly disables diversity capping.
  const genus = toStr(src.genus).trim() || botanicalName.split(/\s+/)[0] || '';

  // Comparisons stay case-insensitive on the raw value; only the OUTPUT is
  // re-cased, so "Ice plant" vs "ice plant" from the model still dedupes.
  const primary = commonNameRaw.toLowerCase();
  const alsoKnownAs = toStrArray(src.alsoKnownAs, 8)
    .filter((n) => n.toLowerCase() !== primary)
    .map(sentenceCase);

  return {
    commonName: sentenceCase(commonNameRaw || botanicalName || 'Unknown plant'),
    alsoKnownAs,
    botanicalName,
    genus,
    family: toStr(src.family).trim(),
    cultivar: toStrOrNull(src.cultivar),
  };
}

// ════════════════════════════ Care specs ════════════════════════════

function normalizeSize(raw: unknown): SizeSpec {
  const src = isObj(raw) ? raw : {};
  return {
    matureHeightCm: normalizeRange(src.matureHeightCm, 1, 15000, { min: 20, max: 60 }),
    matureSpreadCm: normalizeRange(src.matureSpreadCm, 1, 15000, { min: 20, max: 60 }),
    spreadIndefinite: toBool(src.spreadIndefinite),
    yearsToMature: optionalInt(src.yearsToMature, 1, 200),
    supportRequired: toBool(src.supportRequired),
    plantingSpacingCm: optionalNum(src.plantingSpacingCm, 1, 5000),
  };
}

/**
 * Light is two scales; the one that does not apply to the request's setting is
 * nulled. `minDirectHours` is kept for both because placement reports hours and
 * hours-to-hours matching is precise where enum-to-enum is lossy.
 */
function normalizeSun(raw: unknown, setting?: Setting): SunSpec {
  const src = isObj(raw) ? raw : {};
  const minDirectHours = clampNum(src.minDirectHours, 0, 24, 0);
  const hasMax = typeof src.maxDirectHours === 'number' && Number.isFinite(src.maxDirectHours);

  const outdoor = pickEnumOrNull(src.outdoor, OUTDOOR_SUN);
  const indoor = pickEnumOrNull(src.indoor, INDOOR_LIGHT);

  return {
    // Unknown setting: keep whatever the model gave, but never both at once.
    outdoor: setting === 'indoor' ? null : (outdoor ?? (setting === 'outdoor' ? 'full_sun' : null)),
    indoor: setting === 'outdoor' ? null : (indoor ?? (setting === 'indoor' ? 'bright_indirect' : null)),
    minDirectHours,
    // An upper bound below the lower bound is meaningless; widen, don't drop.
    maxDirectHours: hasMax ? clampNum(src.maxDirectHours, minDirectHours, 24, 24) : null,
    toleratesMiddaySun: toBool(src.toleratesMiddaySun),
    note: toStrOrNull(src.note),
  };
}

/** Shared by the summary and full soil shapes. */
function normalizeSoilSummary(raw: unknown): SoilSummary {
  const src = isObj(raw) ? raw : {};
  const phTolerated = pickEnumArrayOr(src.phTolerated, PH_BANDS, 'neutral');
  let phPreferred = pickEnum(src.phPreferred, PH_BANDS, phTolerated[0]);
  // A preference outside the tolerated set is incoherent, and would break an
  // ericaceous check (`phTolerated === ['acidic']`).
  if (!phTolerated.includes(phPreferred)) phPreferred = phTolerated[0];

  return {
    texturesTolerated: pickEnumArrayOr(src.texturesTolerated, SOIL_TEXTURES, 'loam'),
    drainageTolerated: pickEnumArrayOr(src.drainageTolerated, DRAINAGE, 'average'),
    phTolerated,
    phPreferred,
  };
}

function normalizeSoilFull(raw: unknown, setting?: Setting): SoilSpec {
  const src = isObj(raw) ? raw : {};
  const summary = normalizeSoilSummary(raw);
  const waterloggingTolerance = pickEnum(src.waterloggingTolerance, WATERLOGGING, 'none');

  const drainageTolerated = [...summary.drainageTolerated];
  // A plant that tolerates waterlogging necessarily tolerates 'waterlogged'
  // drainage; without this the two fields can contradict each other.
  if (waterloggingTolerance === 'tolerant' && !drainageTolerated.includes('waterlogged')) {
    drainageTolerated.push('waterlogged');
  }

  return {
    ...summary,
    drainageTolerated,
    moisturePreferred: pickEnum(src.moisturePreferred, SOIL_MOISTURE, 'average'),
    waterloggingTolerance,
    phRange: isObj(src.phRange) ? normalizeRange(src.phRange, 0, 14, { min: 6, max: 7 }) : null,
    // A potting mix is only meaningful where something is potted; indoors always,
    // outdoors only when the plant is container-suitable.
    pottingMix: pickEnumOrNull(src.pottingMix, POTTING_MIXES) ?? (setting === 'indoor' ? 'standard' : null),
    amendment: toStrOrNull(src.amendment),
  };
}

/**
 * Watering carries the same infinite-loop hazard as care-plan reminders: the
 * client advances a date cursor by the interval, so the cadence must be a
 * positive integer and only the field matching patternType may be set.
 */
function normalizeWatering(raw: unknown): WateringSpec {
  const src = isObj(raw) ? raw : {};
  const patternType = src.patternType === 'TIMES_PER_WEEK' ? 'TIMES_PER_WEEK' : 'EVERY_N_DAYS';
  return {
    need: pickEnum(src.need, WATERING_NEEDS, 'moderate'),
    patternType,
    everyNDays: patternType === 'EVERY_N_DAYS' ? clampInt(src.everyNDays, 1, 60, 7) : null,
    timesPerWeek: patternType === 'TIMES_PER_WEEK' ? clampInt(src.timesPerWeek, 1, 7, 1) : null,
    winterFactor: Math.round(clampNum(src.winterFactor, 0, 4, 1) * 10) / 10,
    amount: pickEnum(src.amount, WATERING_AMOUNTS, 'moderate'),
    method: pickEnum(src.method, WATERING_METHODS, 'top'),
    checkBeforeWatering: toStr(src.checkBeforeWatering),
    establishmentWeeks: optionalInt(src.establishmentWeeks, 1, 260),
    rainfallSufficientWhenEstablished: toBool(src.rainfallSufficientWhenEstablished),
  };
}

function normalizeHumidity(raw: unknown, setting?: Setting): HumiditySpec {
  const src = isObj(raw) ? raw : {};
  return {
    preferred: pickEnum(src.preferred, HUMIDITY_LEVELS, 'average'),
    toleratesDryAir: toBool(src.toleratesDryAir),
    // Humidity boosting is an indoor intervention; meaningless in open ground.
    boost: setting === 'outdoor' ? null : pickEnumOrNull(src.boost, HUMIDITY_BOOSTS),
  };
}

function normalizeTemperature(raw: unknown): TemperatureSpec {
  const src = isObj(raw) ? raw : {};
  let idealMinC = clampNum(src.idealMinC, -80, 60, 15);
  let idealMaxC = clampNum(src.idealMaxC, -80, 60, 25);
  if (idealMinC > idealMaxC) [idealMinC, idealMaxC] = [idealMaxC, idealMinC];
  return {
    idealMinC,
    idealMaxC,
    // The survival floor can never sit above the comfortable minimum.
    survivalMinC: Math.min(clampNum(src.survivalMinC, -80, 60, idealMinC), idealMinC),
  };
}

function normalizeSafety(raw: unknown): SafetySpec {
  const src = isObj(raw) ? raw : {};
  const toxicToCats = toBool(src.toxicToCats);
  const toxicToDogs = toBool(src.toxicToDogs);
  const toxicToHumans = toBool(src.toxicToHumans);
  const thorny = toBool(src.thorny);
  const anyHazard = toxicToCats || toxicToDogs || toxicToHumans || thorny;
  return {
    toxicToCats,
    toxicToDogs,
    toxicToHumans,
    thorny,
    // Never leave a dangling warning on a harmless plant.
    notes: anyHazard ? toStrOrNull(src.notes) : null,
  };
}

function normalizeExposure(raw: unknown): ExposureSpec {
  const src = isObj(raw) ? raw : {};
  return {
    windTolerance: pickEnum(src.windTolerance, WIND_TOLERANCE, 'average'),
    saltTolerance: toBool(src.saltTolerance),
  };
}

function normalizeMinPot(raw: unknown): MinPotSpec | null {
  if (!isObj(raw)) return null;
  const volume = raw.volumeL;
  return {
    diameterCm: clampNum(raw.diameterCm, 5, 200, 20),
    depthCm: clampNum(raw.depthCm, 5, 200, 20),
    volumeL:
      typeof volume === 'number' && Number.isFinite(volume) && volume > 0
        ? clampNum(volume, 0.1, 1000, 5)
        : null,
  };
}

function normalizeContainer(raw: unknown, setting?: Setting): ContainerSpec {
  const src = isObj(raw) ? raw : {};
  // Indoors everything is potted by definition, so an unreadable verdict there
  // defaults to true rather than to "unknown".
  const potSuitable = toBoolOrNull(src.potSuitable) ?? setting === 'indoor';
  return {
    potSuitable,
    minPot: potSuitable ? normalizeMinPot(src.minPot) : null,
    // Frost-proofing only means something outdoors.
    frostProofPotNeeded:
      potSuitable && setting === 'outdoor' ? (toBoolOrNull(src.frostProofPotNeeded) ?? false) : null,
    repotEveryYears: potSuitable ? optionalInt(src.repotEveryYears, 1, 50) : null,
    notes: toStrOrNull(src.notes),
  };
}

// ════════════════════════════ Hardiness ════════════════════════════

/**
 * Hardiness is meaningful only for a perennial living outdoors. An annual dies at
 * frost by design, so reporting "will not survive winter" as a warning is simply
 * wrong — hence the lifecycle gate rather than a setting gate alone.
 */
function hardinessApplies(setting: Setting | undefined, lifecycle: Lifecycle): boolean {
  return setting === 'outdoor' && lifecycle === 'perennial';
}

function normalizeHardinessSummary(raw: unknown): HardinessSummary | null {
  if (!isObj(raw)) return null;
  const survives = toBoolOrNull(raw.survivesWinterOutdoors);
  // An unreadable verdict yields null, not a guess: telling a user their tender
  // plant survives frost is the one error worth failing on.
  if (survives === null) return null;
  return {
    survivesWinterOutdoors: survives,
    hardyToZone: toStrOrNull(raw.hardyToZone),
    borderline: toBool(raw.borderline),
  };
}

function normalizeOverwintering(raw: unknown): OverwinteringSpec | null {
  if (!isObj(raw)) return null;
  const minTempC = clampNum(raw.minTempC, -20, 40, 5);
  return {
    minTempC,
    maxTempC: clampNum(raw.maxTempC, minTempC, 40, Math.max(minTempC, 12)),
    light: pickEnum(raw.light, OVERWINTERING_LIGHT, 'dark_ok'),
    notes: toStr(raw.notes),
  };
}

/**
 * Repairs the mutually exclusive branches:
 *   survives  → needsCover (+ coverMethod), overwintering fields nulled
 *   !survives → canOverwinterIndoors (+ overwintering), cover fields nulled
 */
function normalizeHardinessFull(raw: unknown): HardinessSpec | null {
  const summary = normalizeHardinessSummary(raw);
  if (!summary || !isObj(raw)) return null;

  if (summary.survivesWinterOutdoors) {
    // Borderline hardiness always implies protection, whatever the model said.
    const needsCover = toBool(raw.needsCover) || summary.borderline;
    return {
      ...summary,
      needsCover,
      coverMethod: needsCover ? pickEnumOrNull(raw.coverMethod, COVER_METHODS) : null,
      canOverwinterIndoors: null,
      overwintering: null,
    };
  }

  const canOverwinterIndoors = toBool(raw.canOverwinterIndoors);
  return {
    ...summary,
    needsCover: null,
    coverMethod: null,
    canOverwinterIndoors,
    overwintering: canOverwinterIndoors ? normalizeOverwintering(raw.overwintering) : null,
  };
}

// ════════════════════════════ Optional profile blocks ════════════════════════

function normalizeFlowering(raw: unknown): FloweringSpec | null {
  if (!isObj(raw)) return null;
  const seasons = seasonArray(raw.seasons);
  const colors = toStrArray(raw.colors, 6);
  const fragrant = toBool(raw.fragrant);
  // An empty flowering block is the same as "does not flower usefully".
  if (!seasons.length && !colors.length && !fragrant) return null;
  return { seasons, colors, fragrant };
}

function normalizePruning(raw: unknown): PruningSpec | null {
  if (!isObj(raw)) return null;
  const note = toStr(raw.note).trim();
  const seasons = seasonArray(raw.seasons);
  if (!note && !seasons.length) return null;
  return { seasons, note };
}

function normalizeEdible(raw: unknown): EdibleSpec | null {
  if (!isObj(raw)) return null;
  const parts = toStrArray(raw.parts, 6);
  if (!parts.length) return null;
  return { parts, harvestSeasons: seasonArray(raw.harvestSeasons) };
}

// ════════════════════════════ Candidate ════════════════════════════

export interface CandidateContext {
  setting?: Setting;
  /** 'certainty' for identify, 'match' for suggest — the other is nulled. */
  scoreKind: 'certainty' | 'match';
}

export function normalizeCandidate(raw: unknown, ctx: CandidateContext): CandidateSummary {
  const src = isObj(raw) ? raw : {};
  const lifecycle = pickEnum(src.lifecycle, LIFECYCLES, 'perennial');
  const isIdentify = ctx.scoreKind === 'certainty';

  const certainty = isIdentify ? (normalizeCertainty(src.certainty) ?? { score: 0, band: certaintyBand(0) }) : null;
  const match = isIdentify ? null : (normalizeMatch(src.match) ?? { score: 0, band: matchBand(0) });

  return {
    identity: normalizeIdentity(src.identity),
    certainty,
    match,
    headline: toStr(src.headline),
    difficulty: pickEnum(src.difficulty, DIFFICULTIES, 'Moderate') as Difficulty,
    plantType: pickEnum(src.plantType, PLANT_TYPES, 'perennial') as PlantType,
    lifecycle,
    foliageRetention: pickEnum(src.foliageRetention, FOLIAGE, 'deciduous') as FoliageRetention,
    growthRate: pickEnum(src.growthRate, GROWTH_RATES, 'moderate') as GrowthRate,
    spreadHabit: pickEnum(src.spreadHabit, SPREAD_HABITS, 'clumping') as SpreadHabit,
    size: normalizeSize(src.size),
    sun: normalizeSun(src.sun, ctx.setting),
    soil: normalizeSoilSummary(src.soil),
    wateringNeed: pickEnum(src.wateringNeed, WATERING_NEEDS, 'moderate') as WateringNeed,
    safety: normalizeSafety(src.safety),
    hardiness: hardinessApplies(ctx.setting, lifecycle)
      ? normalizeHardinessSummary(src.hardiness)
      : null,
    potSuitable: toBoolOrNull(src.potSuitable) ?? ctx.setting === 'indoor',
    // Suggest has nothing to disambiguate.
    disambiguation: isIdentify ? toStrOrNull(src.disambiguation) : null,
  };
}

// ════════════════════════════ Hard constraints ═══════════════════════════════

/** Which constraint a candidate violated, for logging and for guidance text. */
export type ViolationReason =
  | 'petSafeRequired'
  | 'childSafeRequired'
  | 'potOnly'
  | 'mustSurviveWinterOutdoors'
  | 'evergreenRequired'
  | 'excludeRunners'
  | 'maxHeightCm'
  | 'maxSpreadCm';

/**
 * Hard constraints are filters, not preferences. Only a *definite* violation
 * drops a candidate — an unknown (null) block cannot prove one.
 *
 * Size checks use the range MINIMUM deliberately: a plant whose smallest mature
 * height already exceeds the limit definitely cannot fit, whereas one whose
 * range merely straddles the limit may be prunable. The prompt handles the
 * borderline judgement; this is a safety net for the egregious cases.
 */
export function findViolation(
  candidate: CandidateSummary,
  constraints?: SuggestConstraints,
): ViolationReason | null {
  if (!constraints) return null;
  const { safety, size } = candidate;

  if (constraints.petSafeRequired && (safety.toxicToCats || safety.toxicToDogs)) {
    return 'petSafeRequired';
  }
  if (constraints.childSafeRequired && (safety.toxicToHumans || safety.thorny)) {
    return 'childSafeRequired';
  }
  if (constraints.potOnly && !candidate.potSuitable) return 'potOnly';
  if (
    constraints.mustSurviveWinterOutdoors &&
    candidate.hardiness?.survivesWinterOutdoors === false
  ) {
    return 'mustSurviveWinterOutdoors';
  }
  if (constraints.evergreenRequired && candidate.foliageRetention === 'deciduous') {
    return 'evergreenRequired';
  }
  if (constraints.excludeRunners && candidate.spreadHabit === 'runner') return 'excludeRunners';
  if (constraints.maxHeightCm !== undefined && size.matureHeightCm.min > constraints.maxHeightCm) {
    return 'maxHeightCm';
  }
  if (constraints.maxSpreadCm !== undefined) {
    // Unbounded spread can never satisfy a spread cap.
    if (size.spreadIndefinite) return 'maxSpreadCm';
    if (size.matureSpreadCm.min > constraints.maxSpreadCm) return 'maxSpreadCm';
  }
  return null;
}

const VIOLATION_TEXT: Record<ViolationReason, string> = {
  petSafeRequired: 'safe for cats and dogs',
  childSafeRequired: 'safe for children',
  potOnly: 'able to grow in a pot',
  mustSurviveWinterOutdoors: 'winter-hardy in your zone',
  evergreenRequired: 'evergreen',
  excludeRunners: 'not an invasive runner',
  maxHeightCm: 'within your height limit',
  maxSpreadCm: 'within your spread limit',
};

/** Explains an empty result in terms of the constraint that emptied it. */
function guidanceForViolations(reasons: Map<ViolationReason, number>): string | null {
  if (!reasons.size) return null;
  const worst = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return (
    `No options were both suitable for this spot and ${VIOLATION_TEXT[worst]}. ` +
    'Try relaxing that requirement, or growing in a container to change the conditions.'
  );
}

// ════════════════════════════ Response normalizers ═══════════════════════════

export interface NormalizeStats {
  droppedBelowCertaintyFloor: number;
  droppedByConstraint: number;
  droppedAsDuplicate: number;
}

export interface IdentifyNormalizeResult {
  response: IdentifyResponse;
  stats: NormalizeStats;
}

/**
 * Identify: clamp, sort by certainty, drop anything below the floor, then dedupe
 * by species only.
 *
 * No genus or family cap here — unlike suggest, two species of one genus are
 * genuinely different answers to "what is this?", and collapsing them would
 * destroy real information.
 */
export function normalizeIdentifyResponse(
  raw: unknown,
  setting?: Setting,
): IdentifyNormalizeResult {
  const src = isObj(raw) ? raw : {};
  const modelOutcome = pickEnumOrNull(src.outcome, [
    'identified',
    'uncertain',
    'no_plant_detected',
  ] as const);

  const rawCandidates = Array.isArray(src.candidates) ? src.candidates : [];
  const normalized = rawCandidates
    .map((c) => normalizeCandidate(c, { setting, scoreKind: 'certainty' }))
    .sort((a, b) => (b.certainty?.score ?? 0) - (a.certainty?.score ?? 0));

  const aboveFloor = normalized.filter((c) => (c.certainty?.score ?? 0) >= CERTAINTY_FLOOR);
  const droppedBelowCertaintyFloor = normalized.length - aboveFloor.length;

  const { candidates, dropped } = dedupeCandidates(aboveFloor);
  const droppedAsDuplicate =
    dropped.duplicateSpecies + dropped.genusCap + dropped.functionalGroupCap;

  // Outcome is re-derived so it can never disagree with the candidate list the
  // client actually receives.
  let outcome: IdentifyOutcome;
  if (candidates.length > 0) {
    outcome = 'identified';
  } else if (modelOutcome === 'no_plant_detected') {
    outcome = 'no_plant_detected';
  } else {
    outcome = 'uncertain';
  }

  let guidance = toStrOrNull(src.guidance);
  if (outcome !== 'identified' && !guidance) {
    guidance =
      'Not confident enough to name this. A sharper, well-lit photo of a single leaf ' +
      'and of any flower would help.';
  }

  return {
    response: {
      schemaVersion: 4,
      outcome,
      candidates: outcome === 'identified' ? candidates : [],
      guidance: outcome === 'identified' ? toStrOrNull(src.guidance) : guidance,
    },
    stats: { droppedBelowCertaintyFloor, droppedByConstraint: 0, droppedAsDuplicate },
  };
}

export interface SuggestNormalizeResult {
  response: SuggestResponse;
  stats: NormalizeStats;
}

/**
 * Suggest: clamp, sort by match, enforce hard constraints, then dedupe with
 * diversity caps (one per genus, one per family+form+stature group) so the list
 * cannot be five variations on one plant.
 */
export function normalizeSuggestResponse(
  raw: unknown,
  setting?: Setting,
  constraints?: SuggestConstraints,
): SuggestNormalizeResult {
  const src = isObj(raw) ? raw : {};
  const rawCandidates = Array.isArray(src.candidates) ? src.candidates : [];

  const normalized = rawCandidates
    .map((c) => normalizeCandidate(c, { setting, scoreKind: 'match' }))
    .sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));

  const violations = new Map<ViolationReason, number>();
  const allowed = normalized.filter((c) => {
    const reason = findViolation(c, constraints);
    if (reason) {
      violations.set(reason, (violations.get(reason) ?? 0) + 1);
      return false;
    }
    return true;
  });
  const droppedByConstraint = normalized.length - allowed.length;

  const { candidates, dropped } = dedupeCandidates(allowed, {
    maxPerGenus: 1,
    maxPerFunctionalGroup: 1,
  });
  const droppedAsDuplicate =
    dropped.duplicateSpecies + dropped.genusCap + dropped.functionalGroupCap;

  const outcome: SuggestOutcome = candidates.length > 0 ? 'ok' : 'no_matches';

  let guidance = toStrOrNull(src.guidance);
  if (outcome === 'no_matches' && !guidance) {
    guidance =
      guidanceForViolations(violations) ??
      'No suitable plants were found for these conditions. Try relaxing a requirement.';
  }

  return {
    response: { schemaVersion: 4, outcome, candidates, guidance },
    stats: { droppedBelowCertaintyFloor: 0, droppedByConstraint, droppedAsDuplicate },
  };
}

/** Full profile for one plant. Every conditional block is gated as in the list. */
export function normalizePlantProfile(raw: unknown, setting?: Setting): PlantProfile {
  const outer = isObj(raw) ? raw : {};
  const src = isObj(outer.profile) ? outer.profile : outer;
  const lifecycle = pickEnum(src.lifecycle, LIFECYCLES, 'perennial');

  return {
    identity: normalizeIdentity(src.identity),
    summary: toStr(src.summary),
    difficulty: pickEnum(src.difficulty, DIFFICULTIES, 'Moderate') as Difficulty,
    plantType: pickEnum(src.plantType, PLANT_TYPES, 'perennial') as PlantType,
    lifecycle,
    foliageRetention: pickEnum(src.foliageRetention, FOLIAGE, 'deciduous') as FoliageRetention,
    growthRate: pickEnum(src.growthRate, GROWTH_RATES, 'moderate') as GrowthRate,
    spreadHabit: pickEnum(src.spreadHabit, SPREAD_HABITS, 'clumping') as SpreadHabit,
    size: normalizeSize(src.size),
    sun: normalizeSun(src.sun, setting),
    soil: normalizeSoilFull(src.soil, setting),
    watering: normalizeWatering(src.watering),
    humidity: normalizeHumidity(src.humidity, setting),
    temperature: normalizeTemperature(src.temperature),
    safety: normalizeSafety(src.safety),
    exposure: normalizeExposure(src.exposure),
    container: normalizeContainer(src.container, setting),
    hardiness: hardinessApplies(setting, lifecycle) ? normalizeHardinessFull(src.hardiness) : null,
    flowering: normalizeFlowering(src.flowering),
    pruning: normalizePruning(src.pruning),
    plantingSeasons: seasonArray(src.plantingSeasons),
    edible: normalizeEdible(src.edible),
    wildlifeValue: pickEnumArray(src.wildlifeValue, WILDLIFE) as WildlifeValue[],
    companionNotes: toStrOrNull(src.companionNotes),
    commonProblems: toStrArray(src.commonProblems, 4),
  };
}

// ═════════════════ F5 — interpret free-text location ═════════════════════════

const SETTINGS = ['indoor', 'outdoor'] as const;
const HEMISPHERES = ['northern', 'southern'] as const;
const ZONE_SYSTEMS = ['USDA', 'RHS', 'other'] as const;
const WIND_EXPOSURE = ['sheltered', 'normal', 'windy'] as const;
const PH_WITH_UNKNOWN = ['acidic', 'neutral', 'alkaline', 'unknown'] as const;
const WINDOW_DISTANCES = ['windowsill', 'within_1m', '1_to_3m', 'over_3m'] as const;
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
const TEMP_REGIMES = ['heated', 'cool', 'unheated'] as const;
const ANSWER_TYPES = ['text', 'single_choice', 'number'] as const;
const CONFIDENCES = ['high', 'medium', 'low'] as const;

/** Onboarding must not become an interrogation. */
const MAX_QUESTIONS = 3;

/** Assigns only when the value is non-null, keeping optional fields truly absent. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== null && value !== undefined) target[key] = value;
}

/**
 * Converts the model's flat, nullable-everything view into a draft
 * LocalConditions. Returns a loose object because completeness is decided by the
 * request validator, not here.
 */
function draftConditions(raw: unknown, setting: Setting): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const draft: Record<string, unknown> = { setting };

  put(draft, 'regionName', toStrOrNull(raw.regionName));
  put(draft, 'hemisphere', pickEnumOrNull(raw.hemisphere, HEMISPHERES));

  if (setting === 'indoor') {
    const src = isObj(raw.indoor) ? raw.indoor : {};
    const level = pickEnumOrNull(src.humidityLevel, HUMIDITY_LEVELS);
    // Without a humidity level there is no valid indoor branch to build; return
    // the draft as-is and let the validator report the gap.
    if (!level) return draft;

    const humidity: Record<string, unknown> = { level };
    put(humidity, 'percent', optionalNum(src.humidityPercent, 0, 100));

    const indoor: Record<string, unknown> = { humidity };
    put(indoor, 'temperatureRegime', pickEnumOrNull(src.temperatureRegime, TEMP_REGIMES));
    draft.indoor = indoor;
    return draft;
  }

  const src = isObj(raw.outdoor) ? raw.outdoor : {};
  const outdoor: Record<string, unknown> = {};

  // climateZone needs both halves to exist at all.
  const system = pickEnumOrNull(src.climateZoneSystem, ZONE_SYSTEMS);
  const zone = toStrOrNull(src.climateZone);
  if (system && zone) outdoor.climateZone = { system, zone: zone.slice(0, 8) };

  put(outdoor, 'windExposure', pickEnumOrNull(src.windExposure, WIND_EXPOSURE));
  put(outdoor, 'soilTexture', pickEnumOrNull(src.soilTexture, SOIL_TEXTURES));
  put(outdoor, 'soilPh', pickEnumOrNull(src.soilPh, PH_WITH_UNKNOWN));
  put(outdoor, 'drainage', pickEnumOrNull(src.drainage, DRAINAGE));
  put(outdoor, 'floodsSeasonally', toBoolOrNull(src.floodsSeasonally));
  put(outdoor, 'coastal', toBoolOrNull(src.coastal));
  put(outdoor, 'winterMinC', optionalNum(src.winterMinC, -70, 40));
  put(outdoor, 'summerMaxC', optionalNum(src.summerMaxC, -20, 60));

  draft.outdoor = outdoor;
  return draft;
}

/** Same treatment for SuggestPlacement. */
function draftPlacement(raw: unknown, setting: Setting): Record<string, unknown> | null {
  if (!isObj(raw)) return null;

  if (setting === 'indoor') {
    const src = isObj(raw.indoor) ? raw.indoor : {};
    const indoor: Record<string, unknown> = {};
    put(indoor, 'windowDistance', pickEnumOrNull(src.windowDistance, WINDOW_DISTANCES));
    put(indoor, 'directSunHours', optionalNum(src.directSunHours, 0, 24));
    put(indoor, 'windowDirection', pickEnumOrNull(src.windowDirection, COMPASS));
    put(indoor, 'temperatureRegimeOverride',
      pickEnumOrNull(src.temperatureRegimeOverride, TEMP_REGIMES));
    const level = pickEnumOrNull(src.humidityLevel, HUMIDITY_LEVELS);
    if (level) {
      const humidity: Record<string, unknown> = { level };
      put(humidity, 'percent', optionalNum(src.humidityPercent, 0, 100));
      indoor.humidityOverride = humidity;
    }
    return { indoor };
  }

  const src = isObj(raw.outdoor) ? raw.outdoor : {};
  const outdoor: Record<string, unknown> = {};
  put(outdoor, 'directSunHours', optionalNum(src.directSunHours, 0, 24));
  put(outdoor, 'sunDirection', pickEnumOrNull(src.sunDirection, COMPASS));
  put(outdoor, 'windOverride', pickEnumOrNull(src.windOverride, WIND_EXPOSURE));
  const offsetDirection = pickEnumOrNull(src.temperatureOffsetDirection, ['warmer', 'colder'] as const);
  if (offsetDirection) {
    const offset: Record<string, unknown> = { direction: offsetDirection };
    put(offset, 'approxC', optionalNum(src.temperatureOffsetC, 0, 30));
    outdoor.temperatureOffset = offset;
  }
  put(outdoor, 'availableWidthCm', optionalNum(src.availableWidthCm, 1, 100_000));
  put(outdoor, 'availableHeightCm', optionalNum(src.availableHeightCm, 1, 100_000));
  return { outdoor };
}

function normalizeQuestions(raw: unknown): RefinementQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: RefinementQuestion[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    if (!isObj(entry)) continue;
    const question = toStr(entry.question).trim();
    if (!question) continue;

    const answerType = pickEnum(entry.answerType, ANSWER_TYPES, 'text');
    const rawOptions = Array.isArray(entry.options) ? entry.options : [];
    const options =
      answerType === 'single_choice'
        ? rawOptions
            .filter(isObj)
            .map((o) => ({ value: toStr(o.value).trim(), label: toStr(o.label).trim() }))
            .filter((o) => o.value && o.label)
            .slice(0, 6)
        : []; // options are meaningless for text/number input

    // A choice question with no usable options would render as a dead end.
    if (answerType === 'single_choice' && options.length < 2) continue;

    const id = toStr(entry.id).trim() || `q${out.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);

    out.push({
      id,
      question,
      why: toStrOrNull(entry.why),
      answerType,
      options,
      targetField: toStr(entry.targetField).trim(),
      localized: true, // came from the model, which was told the locale
    });
    if (out.length >= MAX_QUESTIONS) break;
  }
  return out;
}

/**
 * Last-resort question when the result is incomplete and the model asked
 * nothing. English-only by necessity — clients supporting several locales should
 * prefer their own copy keyed on `targetField`, which is exactly why that field
 * exists. This should be rare; the prompt always asks.
 */
function fallbackQuestion(scope: LocationScope, setting: Setting): RefinementQuestion {
  if (scope === 'general' && setting === 'outdoor') {
    return {
      localized: false,
      id: 'region',
      question: 'Roughly which area do you live in? A region or the nearest town is enough.',
      why: 'It determines winter hardiness, which decides what survives outdoors.',
      answerType: 'text',
      options: [],
      targetField: 'conditions.outdoor.climateZone',
    };
  }
  if (scope === 'general') {
    return {
      localized: false,
      id: 'humidity',
      question: 'How humid is your home, generally?',
      why: 'Dry indoor air rules out some plants entirely.',
      answerType: 'single_choice',
      options: [
        { value: 'dry', label: 'Dry' },
        { value: 'average', label: 'Average' },
        { value: 'humid', label: 'Humid' },
      ],
      targetField: 'conditions.indoor.humidity',
    };
  }
  return {
    localized: false,
    id: 'sun_hours',
    question: 'Roughly how many hours of direct sun does this spot get on a clear day?',
    why: 'Light is the strongest single factor in what will thrive there.',
    answerType: 'number',
    options: [],
    targetField:
      setting === 'indoor' ? 'placement.indoor.directSunHours' : 'placement.outdoor.directSunHours',
  };
}

export interface InterpretContext {
  scope: LocationScope;
  /** Client hint, used only when the model gives no usable setting. */
  settingHint?: Setting;
  /** For scope 'area': lets an absent setting fall back to the general one. */
  generalSetting?: Setting;
}

/**
 * Normalizes the interpret response.
 *
 * `outcome` is decided by **completeness, not by the model**: the draft is run
 * through the same validator the API applies to client-supplied input, so
 * `resolved` provably means "you can pass this straight to identify/suggest".
 * A consequence worth keeping: if the result is already complete, any questions
 * the model asked anyway are discarded — the user is never asked something
 * non-blocking.
 */
export function normalizeInterpretResponse(
  raw: unknown,
  ctx: InterpretContext,
  validateConditions: (draft: unknown) => LocalConditions | null,
  validatePlacement: (draft: unknown, setting?: Setting) => SuggestPlacement | null,
): InterpretLocationResponse {
  const src = isObj(raw) ? raw : {};

  const setting =
    pickEnumOrNull(src.setting, SETTINGS) ?? ctx.settingHint ?? ctx.generalSetting ?? 'outdoor';

  const conditionsDraft = draftConditions(src.conditions, setting);
  const placementDraft = draftPlacement(src.placement, setting);

  const conditions = conditionsDraft ? validateConditions(conditionsDraft) : null;
  const placement = placementDraft ? validatePlacement(placementDraft, setting) : null;

  // Only the scope's primary output decides completeness; the other is a bonus.
  const primary = ctx.scope === 'general' ? conditions : placement;
  const resolved = primary !== null;

  let questions = resolved ? [] : normalizeQuestions(src.questions);
  if (!resolved && questions.length === 0) {
    questions = [fallbackQuestion(ctx.scope, setting)];
  }

  return {
    schemaVersion: 4,
    outcome: resolved ? 'resolved' : 'needs_refinement',
    conditions,
    placement,
    setting,
    confidence: pickEnum(src.confidence, CONFIDENCES, 'medium'),
    interpretation: toStr(src.interpretation),
    assumptions: toStrArray(src.assumptions, 6),
    questions,
  };
}

/** Exported for tests that need the derived-band rule directly. */
export { certaintyBand, matchBand, hardinessApplies, MAX_QUESTIONS };

// ═════════════════════════ F6 — transcription ════════════════════════════════

/** Fallback guidance. English by design: it ships when the model call failed. */
const NO_SPEECH_GUIDANCE = "I couldn't hear anything — try again closer to the microphone.";
const UNINTELLIGIBLE_GUIDANCE = "I couldn't make that out — try again somewhere quieter.";

/** Words, for the length comparison that catches a rewrite turning into an essay. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * A rewrite is only allowed to be a rewrite.
 *
 * The stage-2 prompt forbids adding content, but a prompt is not an enforcement
 * mechanism, and this is the one place in the product where a model could put
 * words into a quote attributed to the user. So the output is measured against
 * the input and discarded when it has clearly grown: the verbatim transcript is
 * always a safe answer, an invented one never is.
 *
 * The allowance is generous (half as many words again, plus three) because
 * legitimate repairs do lengthen text — "monster a delicious" → "Monstera
 * deliciosa" splits and rejoins words, and punctuation may separate clauses.
 */
function isPlausibleRewrite(rewritten: string, raw: string): boolean {
  const rawWords = wordCount(raw);
  const newWords = wordCount(rewritten);
  return newWords <= Math.ceil(rawWords * 1.5) + 3;
}

export interface TranscriptionNormalizeResult {
  response: TranscribeResponse;
  /** Word-level corrections the model reported, for logging only. */
  repairs: Array<{ from: string; to: string }>;
  /** True when the rewrite was discarded and the verbatim text returned. */
  rejected: boolean;
}

/**
 * Derives the response from the two stages.
 *
 * Outcome is decided here, not by the model: emptiness is a fact about the STT
 * output, and `usable` is the only judgement stage 2 gets to make. `draft` is
 * null when the rewrite failed — then the verbatim transcript is the answer.
 */
export function normalizeTranscription(
  rawText: string,
  confidence: TranscribeConfidence | null,
  draft: TranscribeNormalizeResult | null,
  durationSeconds: number,
): TranscriptionNormalizeResult {
  const raw = (rawText || '').trim();
  const seconds = Number(Math.max(0, durationSeconds).toFixed(1));
  const repairs = Array.isArray(draft?.corrections)
    ? draft!.corrections
        .filter((c) => isObj(c) && typeof c.from === 'string' && typeof c.to === 'string')
        .slice(0, 5)
    : [];

  const base = { schemaVersion: 4 as const, durationSeconds: seconds };

  // Nothing came back from the recogniser: silence, or a mic that caught nothing.
  if (!raw) {
    return {
      response: {
        ...base,
        outcome: 'no_speech_detected',
        transcript: null,
        rawTranscript: null,
        confidence: null,
        guidance: toStrOrNull(draft?.guidance) ?? NO_SPEECH_GUIDANCE,
      },
      repairs,
      rejected: false,
    };
  }

  // There was speech, but stage 2 judged it unusable — noise, or a stock artefact
  // recognisers emit over silence. rawTranscript is still returned: it is the
  // evidence for why the user is being asked to record again.
  if (draft && draft.usable === false) {
    return {
      response: {
        ...base,
        outcome: 'unintelligible',
        transcript: null,
        rawTranscript: raw,
        confidence,
        guidance: toStrOrNull(draft.guidance) ?? UNINTELLIGIBLE_GUIDANCE,
      },
      repairs,
      rejected: false,
    };
  }

  const rewritten = toStr(draft?.transcript).trim();
  const usable = rewritten && isPlausibleRewrite(rewritten, raw);

  return {
    response: {
      ...base,
      outcome: 'transcribed',
      transcript: usable ? rewritten : raw,
      rawTranscript: raw,
      confidence,
      guidance: null,
    },
    repairs,
    rejected: Boolean(rewritten) && !usable,
  };
}
