/**
 * Plants AI service — provider-agnostic gateway for the /v2/ai endpoints.
 *
 * Implements the handoff functions F1 (identify_plant), F2
 * (suggest_plants_for_area) and F3 (generate_care_plan) on top of an
 * OpenAI-compatible chat-completions API with strict structured outputs.
 *
 * Providers (selected by config/ai provider):
 *   - 'openai' : real calls. Vision inputs are sent as data-URL image parts
 *                placed BEFORE the text part; outputs are constrained with
 *                response_format json_schema (strict) so parsing never guesses.
 *   - 'mock'   : deterministic, network-free provider for tests/local dev.
 *                Scriptable via setMockAiScript so tests can drive refusal,
 *                upstream-failure and bad-cadence cases.
 *
 * Post-processing owned by this layer — the model is never trusted for
 * anything the client acts on:
 *   - candidates are score-clamped (0-100 int) and sorted best-first;
 *   - the v3 `care` block is range-clamped and its conditional branches are
 *     REPAIRED to match the request's setting (winter/container are outdoor-
 *     only; cover vs. overwintering are mutually exclusive);
 *   - hard constraints (pet-safe, pot-only, must-survive-winter) are enforced
 *     by dropping violators, not by trusting the prompt;
 *   - care-plan cadences are clamped (every_n_weeks >= 1, times_per_week 1-7,
 *     the unused field of the chosen pattern_type nulled out).
 *
 * Repair over retry: a semantic inconsistency in one sub-field is fixed in
 * place rather than triggering a second (expensive, high-latency, possibly
 * vision) call. Genuinely unknowable values are left null — "unknown" is a
 * legitimate answer the client renders, whereas a fabricated hardiness verdict
 * could get a plant killed.
 */
import OpenAI from 'openai';
import { loadAiConfig, PlantsAiConfig } from '../config/ai';
import { logger } from '../config/logger';
import { CANDIDATES_V3_SCHEMA, CARE_PLAN_SCHEMA } from '../llm/schemas';
import {
  buildCarePlanUserMessage,
  buildIdentifyUserMessage,
  buildSuggestUserMessage,
  CARE_PLAN_SYSTEM_PROMPT,
  IDENTIFY_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
} from '../llm/prompts';
import {
  CandidateCare,
  CandidatesResponseV3,
  CarePlanInput,
  CarePlanReminder,
  CarePlanResponse,
  ContainerSpec,
  HumiditySpec,
  IdentifyPlantInput,
  MinPotSpec,
  OverwinteringSpec,
  PlantAISuggestionV3,
  Setting,
  SoilSpec,
  SuggestConstraints,
  SuggestPlantsInput,
  SunExposureSpec,
  TemperatureSpec,
  ToxicitySpec,
  WateringSpec,
  WinterSpec,
} from '../llm/types';
import { settingOf } from '../llm/validation';
import { getOpenAiApiKey } from './openAiSecret';

// ──────────────────────────── Errors ────────────────────────────

/** The model declined to answer — mapped to HTTP 422 at the route layer. */
export class AiRefusalError extends Error {
  constructor() {
    super('The AI could not process this request');
    this.name = 'AiRefusalError';
  }
}

/** Upstream/model/network failure — mapped to HTTP 502 at the route layer. */
export class AiUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiUpstreamError';
  }
}

// ──────────────────────── Primitive coercion helpers ────────────────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampScore(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  return Math.min(100, Math.max(0, Math.round(v)));
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return Math.round(clampNum(v, min, max, fallback));
}

function pickEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Enum member or null — used where "unknown" is a valid answer. */
function pickEnumOrNull<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

function toStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function toStrOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

/** Strict boolean read — anything else is "unknown", not false. */
function toBoolOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

// ──────────────────────── v3 care normalization ────────────────────────

const WATERING_NEEDS = ['low', 'moderate', 'high'] as const;
const WATERING_AMOUNTS = ['light', 'moderate', 'thorough'] as const;
const WATERING_METHODS = [
  'top',
  'bottom',
  'soak_and_dry',
  'keep_evenly_moist',
  'misting_only',
] as const;
const SUN_CATEGORIES = [
  'full_sun',
  'partial_sun',
  'bright_indirect',
  'partial_shade',
  'full_shade',
] as const;
const SOIL_MEDIA = [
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
] as const;
const SOIL_DRAINAGE = [
  'tolerates_wet',
  'moderate',
  'well_drained',
  'very_well_drained',
] as const;
const HUMIDITY_LEVELS = ['dry', 'average', 'humid'] as const;
const HUMIDITY_BOOSTS = [
  'none',
  'occasional_misting',
  'pebble_tray',
  'humidifier',
] as const;
const COVER_METHODS = ['mulch', 'fleece_wrap', 'move_to_sheltered_spot'] as const;
const OVERWINTERING_LIGHT = ['dark_ok', 'bright'] as const;

/**
 * Watering carries the same infinite-loop hazard as care-plan reminders: the
 * client steps a date cursor by the interval, so the cadence must be a
 * positive integer and only the field matching patternType may be set.
 */
function normalizeWatering(raw: unknown): WateringSpec | null {
  if (!isObj(raw)) return null;
  const patternType = raw.patternType === 'TIMES_PER_WEEK' ? 'TIMES_PER_WEEK' : 'EVERY_N_DAYS';
  return {
    need: pickEnum(raw.need, WATERING_NEEDS, 'moderate'),
    patternType,
    everyNDays: patternType === 'EVERY_N_DAYS' ? clampInt(raw.everyNDays, 1, 60, 7) : null,
    timesPerWeek: patternType === 'TIMES_PER_WEEK' ? clampInt(raw.timesPerWeek, 1, 7, 1) : null,
    winterFactor: Math.round(clampNum(raw.winterFactor, 0, 4, 1) * 10) / 10,
    amount: pickEnum(raw.amount, WATERING_AMOUNTS, 'moderate'),
    method: pickEnum(raw.method, WATERING_METHODS, 'top'),
    checkBeforeWatering: toStr(raw.checkBeforeWatering),
  };
}

function normalizeSun(raw: unknown): SunExposureSpec | null {
  if (!isObj(raw)) return null;
  const minDirectHours = clampNum(raw.minDirectHours, 0, 24, 0);
  const hasMax = typeof raw.maxDirectHours === 'number' && Number.isFinite(raw.maxDirectHours);
  return {
    category: pickEnum(raw.category, SUN_CATEGORIES, 'bright_indirect'),
    minDirectHours,
    // An upper bound below the lower bound is meaningless; widen rather than drop.
    maxDirectHours: hasMax ? clampNum(raw.maxDirectHours, minDirectHours, 24, 24) : null,
    toleratesMiddaySun: toBoolOrNull(raw.toleratesMiddaySun) ?? false,
  };
}

function normalizeSoil(raw: unknown): SoilSpec | null {
  if (!isObj(raw)) return null;
  const types = Array.isArray(raw.types)
    ? [...new Set(raw.types.filter((t): t is SoilSpec['types'][number] =>
        typeof t === 'string' && (SOIL_MEDIA as readonly string[]).includes(t),
      ))]
    : [];
  let phMin = clampNum(raw.phMin, 0, 14, 6);
  let phMax = clampNum(raw.phMax, 0, 14, 7);
  if (phMin > phMax) [phMin, phMax] = [phMax, phMin];
  return {
    types,
    drainage: pickEnum(raw.drainage, SOIL_DRAINAGE, 'well_drained'),
    phMin,
    phMax,
    phDescriptor: toStr(raw.phDescriptor),
    amendment: toStrOrNull(raw.amendment),
  };
}

function normalizeHumidity(raw: unknown, setting?: Setting): HumiditySpec | null {
  if (!isObj(raw)) return null;
  return {
    preferred: pickEnum(raw.preferred, HUMIDITY_LEVELS, 'average'),
    toleratesDryAir: toBoolOrNull(raw.toleratesDryAir) ?? false,
    // Humidity boosting is an indoor intervention; meaningless in open ground.
    boost: setting === 'outdoor' ? null : pickEnumOrNull(raw.boost, HUMIDITY_BOOSTS),
  };
}

function normalizeTemperature(raw: unknown): TemperatureSpec | null {
  if (!isObj(raw)) return null;
  let idealMinC = clampNum(raw.idealMinC, -80, 60, 15);
  let idealMaxC = clampNum(raw.idealMaxC, -80, 60, 25);
  if (idealMinC > idealMaxC) [idealMinC, idealMaxC] = [idealMaxC, idealMinC];
  // The survival floor can never sit above the comfortable minimum.
  const survivalMinC = Math.min(clampNum(raw.survivalMinC, -80, 60, idealMinC), idealMinC);
  return { idealMinC, idealMaxC, survivalMinC };
}

function normalizeToxicity(raw: unknown): ToxicitySpec | null {
  if (!isObj(raw)) return null;
  const toxicToCats = toBoolOrNull(raw.toxicToCats) ?? false;
  const toxicToDogs = toBoolOrNull(raw.toxicToDogs) ?? false;
  const toxicToHumans = toBoolOrNull(raw.toxicToHumans) ?? false;
  const anyToxic = toxicToCats || toxicToDogs || toxicToHumans;
  return {
    toxicToCats,
    toxicToDogs,
    toxicToHumans,
    // Never leave a dangling warning string on a non-toxic plant.
    notes: anyToxic ? toStrOrNull(raw.notes) : null,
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
 * Repairs the winter decision tree. The two branches are mutually exclusive,
 * so whichever one does not match `survivesWinterOutdoors` is nulled out.
 * An unreadable verdict yields null (unknown) rather than a guess — telling a
 * user their tender plant survives frost is the one error worth failing on.
 */
function normalizeWinter(raw: unknown): WinterSpec | null {
  if (!isObj(raw)) return null;
  const survives = toBoolOrNull(raw.survivesWinterOutdoors);
  if (survives === null) return null;

  const borderline = toBoolOrNull(raw.borderline) ?? false;
  const base = {
    survivesWinterOutdoors: survives,
    hardyToZone: toStrOrNull(raw.hardyToZone),
    borderline,
  };

  if (survives) {
    // Borderline hardiness always implies protection, whatever the model said.
    const needsCover = (toBoolOrNull(raw.needsCover) ?? false) || borderline;
    return {
      ...base,
      needsCover,
      coverMethod: needsCover ? pickEnumOrNull(raw.coverMethod, COVER_METHODS) : null,
      canOverwinterIndoors: null,
      overwintering: null,
    };
  }

  const canOverwinterIndoors = toBoolOrNull(raw.canOverwinterIndoors) ?? false;
  return {
    ...base,
    needsCover: null,
    coverMethod: null,
    canOverwinterIndoors,
    overwintering: canOverwinterIndoors ? normalizeOverwintering(raw.overwintering) : null,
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

function normalizeContainer(raw: unknown): ContainerSpec | null {
  if (!isObj(raw)) return null;
  const potSuitable = toBoolOrNull(raw.potSuitable);
  if (potSuitable === null) return null;
  return {
    potSuitable,
    minPot: potSuitable ? normalizeMinPot(raw.minPot) : null,
    frostProofPotNeeded: potSuitable ? toBoolOrNull(raw.frostProofPotNeeded) ?? false : null,
    notes: toStrOrNull(raw.notes),
  };
}

/**
 * Care is all-or-nothing: strict structured outputs guarantee every sub-block
 * exists, so a missing one means the payload is not trustworthy and the whole
 * block becomes null. That keeps the client to a single null check instead of
 * eight, and avoids inventing care data that would read as authoritative.
 */
export function normalizeCare(raw: unknown, setting?: Setting): CandidateCare | null {
  if (!isObj(raw)) return null;

  const watering = normalizeWatering(raw.watering);
  const sun = normalizeSun(raw.sun);
  const soil = normalizeSoil(raw.soil);
  const humidity = normalizeHumidity(raw.humidity, setting);
  const temperature = normalizeTemperature(raw.temperature);
  const toxicity = normalizeToxicity(raw.toxicity);
  if (!watering || !sun || !soil || !humidity || !temperature || !toxicity) return null;

  const isOutdoor = setting === 'outdoor';
  return {
    watering,
    sun,
    soil,
    humidity,
    temperature,
    toxicity,
    // Winter hardiness and pot sizing only mean anything for a plant living
    // outside; indoors (or with no stated setting) they are deliberately null.
    winter: isOutdoor ? normalizeWinter(raw.winter) : null,
    container: isOutdoor ? normalizeContainer(raw.container) : null,
  };
}

/**
 * Hard constraints are filters, not preferences. Only a definite violation
 * drops a candidate — an unknown (null) block cannot prove one.
 */
function violatesHardConstraints(
  candidate: PlantAISuggestionV3,
  constraints?: SuggestConstraints,
): boolean {
  const care = candidate.care;
  if (!constraints || !care) return false;
  if (constraints.petSafeRequired && (care.toxicity.toxicToCats || care.toxicity.toxicToDogs)) {
    return true;
  }
  if (constraints.potOnly && care.container?.potSuitable === false) return true;
  if (constraints.mustSurviveWinterOutdoors && care.winter?.survivesWinterOutdoors === false) {
    return true;
  }
  return false;
}

export interface NormalizeContext {
  setting?: Setting;
  constraints?: SuggestConstraints;
  /** Identify keeps the disambiguation hint; suggest has nothing to disambiguate. */
  allowDisambiguation?: boolean;
}

/**
 * Clamps scores, normalizes/repairs the care block, drops hard-constraint
 * violators and sorts best-first.
 */
export function normalizeCandidatesV3(
  response: unknown,
  ctx: NormalizeContext = {},
): CandidatesResponseV3 {
  const rawCandidates =
    isObj(response) && Array.isArray(response.candidates) ? response.candidates : [];

  const normalized = rawCandidates.filter(isObj).map((c) => ({
    ...(c as unknown as PlantAISuggestionV3),
    matchScore: clampScore(c.matchScore),
    care: normalizeCare(c.care, ctx.setting),
    disambiguation: ctx.allowDisambiguation ? toStrOrNull(c.disambiguation) : null,
  }));

  const candidates = normalized
    .filter((c) => !violatesHardConstraints(c, ctx.constraints))
    .sort((a, b) => b.matchScore - a.matchScore);

  const dropped = normalized.length - candidates.length;
  if (dropped > 0) {
    logger.info('Dropped AI candidates violating hard constraints', {
      dropped,
      remaining: candidates.length,
    });
  }

  return { schemaVersion: 3, candidates };
}

// ──────────────────────── Care-plan normalization ────────────────────────

/**
 * Enforces the CRITICAL cadence rule from the handoff spec: the client
 * advances a date cursor by the reminder interval, so a non-positive step
 * (every_n_weeks = 0, times_per_week > 7) freezes the app in an infinite
 * loop. Clamp after parsing, never trust the model:
 *   every_n_weeks  = max(1, floor(n))            when EVERY_N_WEEKS
 *   times_per_week = min(7, max(1, floor(n)))    when TIMES_PER_WEEK
 * and null out the field not used by the chosen pattern_type.
 */
export function clampCarePlanReminder(reminder: CarePlanReminder): CarePlanReminder {
  const out = { ...reminder };
  if (out.pattern_type === 'TIMES_PER_WEEK') {
    const raw = typeof out.times_per_week === 'number' && Number.isFinite(out.times_per_week)
      ? out.times_per_week
      : 1;
    out.times_per_week = Math.min(7, Math.max(1, Math.floor(raw)));
    out.every_n_weeks = null;
  } else {
    const raw = typeof out.every_n_weeks === 'number' && Number.isFinite(out.every_n_weeks)
      ? out.every_n_weeks
      : 1;
    out.every_n_weeks = Math.max(1, Math.floor(raw));
    out.times_per_week = null;
  }
  if (!out.time_of_day || !/^\d{2}:\d{2}$/.test(out.time_of_day)) {
    out.time_of_day = '09:00';
  }
  return out;
}

export function normalizeCarePlan(response: CarePlanResponse): CarePlanResponse {
  return {
    plan_summary: response.plan_summary,
    reminders: (response.reminders || []).map(clampCarePlanReminder),
  };
}

// ──────────────────────────── OpenAI provider ────────────────────────────

let openaiClient: OpenAI | null = null;
let clientKey: string | null = null;

async function getOpenAI(cfg: PlantsAiConfig): Promise<OpenAI> {
  const apiKey = await getOpenAiApiKey();
  if (!openaiClient || clientKey !== apiKey) {
    openaiClient = new OpenAI({
      apiKey,
      timeout: cfg.timeoutMs,
      ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    });
    clientKey = apiKey;
  }
  return openaiClient;
}

type UserContent = OpenAI.Chat.Completions.ChatCompletionContentPart[];

/** Builds the user content parts — image (data URL) BEFORE the text part. */
function buildUserContent(text: string, photoBase64?: string, mediaType?: string): UserContent {
  const parts: UserContent = [];
  if (photoBase64 && mediaType) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${mediaType};base64,${photoBase64}` },
    });
  }
  parts.push({ type: 'text', text });
  return parts;
}

/**
 * One structured chat-completions call: system prompt + user content, output
 * constrained to `schema` via strict structured outputs. A model refusal is
 * surfaced as AiRefusalError; transport/API errors and malformed output as
 * AiUpstreamError.
 */
async function structuredCallOpenAI<T>(
  fn: string,
  system: string,
  schemaName: string,
  schema: Record<string, unknown>,
  content: UserContent,
): Promise<T> {
  const cfg = loadAiConfig();
  const client = await getOpenAI(cfg);
  const start = Date.now();

  let completion: OpenAI.Chat.Completions.ChatCompletion;
  try {
    completion = await client.chat.completions.create({
      model: cfg.model,
      max_completion_tokens: cfg.maxOutputTokens,
      reasoning_effort: cfg.reasoningEffort as 'low' | 'medium' | 'high',
      response_format: {
        type: 'json_schema',
        json_schema: { name: schemaName, strict: true, schema },
      },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content },
      ],
    });
  } catch (err) {
    const status = (err as { status?: number }).status;
    logger.warn('Plants AI provider request failed', {
      fn,
      model: cfg.model,
      status,
      error: (err as Error).message,
    });
    throw new AiUpstreamError('AI service unavailable');
  }

  const latencyMs = Date.now() - start;
  const message = completion.choices[0]?.message;

  // Check for a refusal BEFORE reading content (handoff §2).
  if (message?.refusal) {
    logger.warn('Plants AI model refused the request', { fn, model: cfg.model });
    throw new AiRefusalError();
  }

  const usage = completion.usage;
  logger.info('Plants AI call completed', {
    fn,
    model: cfg.model,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    latencyMs,
  });

  const text = message?.content;
  if (!text) {
    throw new AiUpstreamError('AI response contained no content');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    // With strict structured outputs this should never happen; treat it as an
    // upstream fault rather than surfacing garbage to the client.
    throw new AiUpstreamError('AI response was not valid JSON');
  }
}

// ──────────────────────────── Mock provider ────────────────────────────

export type MockAiScript =
  | { kind: 'result'; value: unknown }
  | { kind: 'refusal' }
  | { kind: 'error' };

/**
 * Scripted outputs for the mock provider, consumed one per call (FIFO). Lets
 * tests drive refusal/upstream-failure/bad-cadence cases deterministically.
 * When the queue is empty the mock returns stable defaults per function.
 */
let mockQueue: MockAiScript[] = [];

/** Test helper — script the next mock outputs (FIFO). */
export function setMockAiScript(scripts: MockAiScript[]): void {
  mockQueue = [...scripts];
}

/** Full v3 care block for the mock provider — an outdoor-capable houseplant. */
const MOCK_CARE = {
  watering: {
    need: 'moderate',
    patternType: 'EVERY_N_DAYS',
    everyNDays: 8,
    timesPerWeek: null,
    winterFactor: 2,
    amount: 'thorough',
    method: 'soak_and_dry',
    checkBeforeWatering: 'Let the top 2-3 cm of soil dry out first.',
  },
  sun: {
    category: 'bright_indirect',
    minDirectHours: 0,
    maxDirectHours: 2,
    toleratesMiddaySun: false,
  },
  soil: {
    types: ['standard_potting_mix', 'orchid_bark'],
    drainage: 'well_drained',
    phMin: 5.5,
    phMax: 7,
    phDescriptor: 'slightly acidic',
    amendment: 'Mix in 30% perlite or bark for aeration.',
  },
  humidity: { preferred: 'humid', toleratesDryAir: false, boost: 'pebble_tray' },
  temperature: { idealMinC: 18, idealMaxC: 27, survivalMinC: 10 },
  toxicity: {
    toxicToCats: true,
    toxicToDogs: true,
    toxicToHumans: true,
    notes: 'Calcium oxalate crystals irritate the mouth if chewed.',
  },
  winter: {
    survivesWinterOutdoors: false,
    hardyToZone: '11a',
    needsCover: null,
    coverMethod: null,
    canOverwinterIndoors: true,
    overwintering: {
      minTempC: 12,
      maxTempC: 20,
      light: 'bright',
      notes: 'Keep bright and water sparingly until spring.',
    },
    borderline: false,
  },
  container: {
    potSuitable: true,
    minPot: { diameterCm: 30, depthCm: 30, volumeL: 20 },
    frostProofPotNeeded: false,
    notes: 'Repot every two years into the next pot size up.',
  },
};

const MOCK_CANDIDATE = {
  name: 'Swiss Cheese Plant',
  species: 'Monstera deliciosa',
  matchScore: 91,
  notes: 'Distinctive fenestrated leaves visible in the photo.',
  watering: 'Every 7-10 days; let the top 2-3 cm of soil dry out first.',
  light: 'Bright, indirect light; avoid direct midday sun.',
  otherCare: 'Wipe leaves monthly; provide a moss pole for climbing.',
  difficulty: 'Easy',
  heightRange: '100–250 cm',
  soilType: 'Well-draining aroid mix',
  phMin: 5.5,
  phMax: 7.0,
  phDescriptor: 'slightly acidic',
  care: MOCK_CARE,
  disambiguation: null,
};

function mockCandidates(): unknown {
  return {
    candidates: [
      MOCK_CANDIDATE,
      {
        ...MOCK_CANDIDATE,
        name: 'Split-Leaf Philodendron',
        species: 'Thaumatophyllum bipinnatifidum',
        matchScore: 34,
        notes: 'Similar leaf silhouette but different fenestration pattern.',
      },
      {
        ...MOCK_CANDIDATE,
        name: 'Mini Monstera',
        species: 'Rhaphidophora tetrasperma',
        matchScore: 12,
        notes: 'Much smaller leaves than the specimen shown.',
        difficulty: 'Moderate',
      },
    ],
  };
}

function mockCarePlan(): CarePlanResponse {
  return {
    plan_summary:
      'Scheduled weekly watering year-round and monthly feeding through the growing season. ' +
      'Hemisphere was not provided, so a northern-hemisphere season window is assumed.',
    reminders: [
      {
        category: 'watering',
        short_name: 'Water',
        description: 'Water thoroughly when the top 2-3 cm of soil are dry; drain the saucer.',
        pattern_type: 'EVERY_N_WEEKS',
        every_n_weeks: 1,
        times_per_week: null,
        start_month_day: '01-01',
        end_month_day: '12-31',
        time_of_day: '09:00',
      },
      {
        category: 'fertilizing',
        short_name: 'Feed with balanced NPK',
        description: 'Apply a balanced liquid fertilizer at half strength during active growth.',
        pattern_type: 'EVERY_N_WEEKS',
        every_n_weeks: 4,
        times_per_week: null,
        start_month_day: '03-01',
        end_month_day: '09-30',
        time_of_day: '09:00',
      },
    ],
  };
}

function runMock<T>(defaultValue: T): T {
  const scripted = mockQueue.shift();
  if (!scripted) return defaultValue;
  if (scripted.kind === 'refusal') throw new AiRefusalError();
  if (scripted.kind === 'error') throw new AiUpstreamError('AI service unavailable');
  return scripted.value as T;
}

// ──────────────────────────── Public API ────────────────────────────

/** F1 — identify a plant the user HAS from photo and/or description. */
export async function identifyPlant(input: IdentifyPlantInput): Promise<CandidatesResponseV3> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockCandidates())
      : await structuredCallOpenAI<unknown>(
          'identify_plant',
          IDENTIFY_SYSTEM_PROMPT,
          'plant_candidates_v3',
          CANDIDATES_V3_SCHEMA,
          buildUserContent(buildIdentifyUserMessage(input), input.photoBase64, input.mediaType),
        );
  return normalizeCandidatesV3(raw, {
    setting: input.conditions?.setting,
    allowDisambiguation: true,
  });
}

/** F2 — recommend plants the user might WANT for a specific area. */
export async function suggestPlantsForArea(
  input: SuggestPlantsInput,
): Promise<CandidatesResponseV3> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockCandidates())
      : await structuredCallOpenAI<unknown>(
          'suggest_plants_for_area',
          SUGGEST_SYSTEM_PROMPT,
          'plant_candidates_v3',
          CANDIDATES_V3_SCHEMA,
          buildUserContent(buildSuggestUserMessage(input), input.photoBase64, input.mediaType),
        );
  return normalizeCandidatesV3(raw, {
    setting: settingOf(input.conditions, input.placement),
    constraints: input.constraints,
  });
}

/** F3 — turn a plant (+ area + climate) into a ready-to-insert reminder plan. */
export async function generateCarePlan(input: CarePlanInput): Promise<CarePlanResponse> {
  const cfg = loadAiConfig();
  const isoDate = new Date().toISOString().slice(0, 10);
  const raw =
    cfg.provider === 'mock'
      ? runMock(mockCarePlan())
      : await structuredCallOpenAI<CarePlanResponse>(
          'generate_care_plan',
          CARE_PLAN_SYSTEM_PROMPT,
          'care_plan',
          CARE_PLAN_SCHEMA,
          buildUserContent(buildCarePlanUserMessage(input, isoDate)),
        );
  return normalizeCarePlan(raw);
}

/** Test helper — clears the memoized client and scripted outputs. */
export function resetAiService(): void {
  openaiClient = null;
  clientKey = null;
  mockQueue = [];
}
