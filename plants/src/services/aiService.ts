/**
 * Plants AI service — provider-agnostic gateway for the /v2/ai endpoints.
 *
 * Functions:
 *   F1 identify_plant          → POST /v2/ai/identify      (lean candidate list)
 *   F2 suggest_plants_for_area → POST /v2/ai/suggest        (lean candidate list)
 *   F4 plant_profile           → POST /v2/ai/plant-profile  (full care for one plant)
 *   F5 interpret_location      → POST /v2/ai/interpret-location (free text → conditions)
 *   F3 generate_care_plan      → POST /v2/ai/care-plan      (reminder schedule)
 *   F6 transcribe_audio        → POST /v2/ai/transcribe     (voice note → text)
 *
 * F6 is the only two-stage function: no chat model takes audio input, so it runs
 * a dedicated speech-to-text model first and then a text-only rewrite pass that
 * repairs mis-heard plant names. Stage 2 is an enhancement — if it fails the
 * verbatim transcript is still returned.
 *
 * Providers (config/ai `provider`):
 *   - 'openai' : real calls. Vision inputs are sent as data-URL image parts
 *                placed BEFORE the text part; outputs are constrained with
 *                response_format json_schema (strict) so parsing never guesses.
 *   - 'mock'   : deterministic, network-free provider for tests/local dev.
 *                Scriptable via setMockAiScript.
 *
 * All trust-boundary post-processing lives in ./aiNormalize — clamping, branch
 * repair, hard-constraint filtering, near-duplicate collapsing and outcome
 * derivation. This file is provider plumbing only.
 */
import OpenAI, { toFile } from 'openai';
import { loadAiConfig, PlantsAiConfig } from '../config/ai';
import { logger } from '../config/logger';
import {
  CARE_PLAN_SCHEMA,
  IDENTIFY_SCHEMA,
  INTERPRET_LOCATION_SCHEMA,
  PLANT_PROFILE_SCHEMA,
  SUGGEST_SCHEMA,
  TRANSCRIBE_NORMALIZE_SCHEMA,
} from '../llm/schemas';
import {
  buildCarePlanUserMessage,
  buildIdentifyUserMessage,
  buildInterpretLocationUserMessage,
  buildPlantProfileUserMessage,
  buildSuggestUserMessage,
  buildTranscribeUserMessage,
  CARE_PLAN_SYSTEM_PROMPT,
  IDENTIFY_SYSTEM_PROMPT,
  INTERPRET_LOCATION_SYSTEM_PROMPT,
  PLANT_PROFILE_SYSTEM_PROMPT,
  STT_VOCABULARY_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
  TRANSCRIBE_SYSTEM_PROMPT,
} from '../llm/prompts';
import {
  CarePlanInput,
  CarePlanReminder,
  CarePlanResponse,
  IdentifyPlantInput,
  IdentifyResponse,
  InterpretLocationInput,
  InterpretLocationResponse,
  PlantProfileInput,
  PlantProfileResponse,
  SuggestPlantsInput,
  SuggestResponse,
  TranscribeAudioInput,
  TranscribeConfidence,
  TranscribeNormalizeResult,
  TranscribeResponse,
} from '../llm/types';
import {
  normalizeIdentifyResponse,
  normalizeInterpretResponse,
  normalizePlantProfile,
  normalizeSuggestResponse,
  normalizeTranscription,
  NormalizeStats,
} from './aiNormalize';
import {
  settingOf,
  validatedConditionsOrNull,
  validatedPlacementOrNull,
} from '../llm/validation';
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

// ──────────────────────── Care-plan post-processing ──────────────────────────

/**
 * Enforces the CRITICAL cadence rule: the client generates reminder occurrences
 * by advancing a date cursor by the interval, so a non-positive step
 * (every_n_weeks = 0, times_per_week > 7) freezes the app in an infinite loop.
 * Clamp after parsing, never trust the model:
 *   every_n_weeks  = max(1, floor(n))            when EVERY_N_WEEKS
 *   times_per_week = min(7, max(1, floor(n)))    when TIMES_PER_WEEK
 * and null out the field not used by the chosen pattern_type.
 */
export function clampCarePlanReminder(reminder: CarePlanReminder): CarePlanReminder {
  const out = { ...reminder };
  if (out.pattern_type === 'TIMES_PER_WEEK') {
    const raw =
      typeof out.times_per_week === 'number' && Number.isFinite(out.times_per_week)
        ? out.times_per_week
        : 1;
    out.times_per_week = Math.min(7, Math.max(1, Math.floor(raw)));
    out.every_n_weeks = null;
  } else {
    const raw =
      typeof out.every_n_weeks === 'number' && Number.isFinite(out.every_n_weeks)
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
 * One structured chat-completions call, output constrained to `schema` via strict
 * structured outputs. A model refusal surfaces as AiRefusalError; transport/API
 * errors and malformed output as AiUpstreamError.
 */
async function structuredCallOpenAI<T>(
  fn: string,
  system: string,
  schemaName: string,
  schema: Record<string, unknown>,
  content: UserContent,
  modelOverride?: string,
): Promise<T> {
  const cfg = loadAiConfig();
  const model = modelOverride || cfg.model;
  const client = await getOpenAI(cfg);
  const start = Date.now();

  let completion: OpenAI.Chat.Completions.ChatCompletion;
  try {
    completion = await client.chat.completions.create({
      model,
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
      model,
      status,
      error: (err as Error).message,
    });
    throw new AiUpstreamError('AI service unavailable');
  }

  const latencyMs = Date.now() - start;
  const choice = completion.choices[0];
  const message = choice?.message;

  // Check for a refusal BEFORE reading content.
  if (message?.refusal) {
    logger.warn('Plants AI model refused the request', { fn, model });
    throw new AiRefusalError();
  }

  // A length stop means the JSON is truncated. Under strict structured outputs
  // that is unparseable, so say so explicitly rather than reporting a generic
  // parse failure — this is the symptom to watch when the schema grows.
  if (choice?.finish_reason === 'length') {
    logger.error('Plants AI response hit the output-token ceiling', {
      fn,
      model,
      maxOutputTokens: cfg.maxOutputTokens,
    });
    throw new AiUpstreamError('AI response was truncated');
  }

  const usage = completion.usage;
  logger.info('Plants AI call completed', {
    fn,
    model,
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

// ─────────────────────── Speech-to-text (F6, stage 1) ────────────────────────

/** Verbatim engine output plus whatever confidence the engine reported. */
export interface RawTranscription {
  text: string;
  confidence: TranscribeConfidence | null;
}

/**
 * BCP-47 → the ISO-639-1 hint the STT engine takes ("pl-PL" → "pl").
 *
 * Returning undefined is a real answer, not a failure: it leaves the engine on
 * auto-detect, which is better than forcing a wrong language. Polish plant names
 * put through an English model are unusable, and so is the reverse.
 */
export function sttLanguageOf(locale: string): string | undefined {
  const primary = locale.split('-')[0]?.toLowerCase();
  return primary && primary.length === 2 ? primary : undefined;
}

/** Only the gpt-4o transcribe family returns per-token logprobs. */
function sttSupportsLogprobs(model: string): boolean {
  return /^gpt-4o(-mini)?-transcribe/.test(model);
}

/**
 * Mean token logprob → a 0-100 score.
 *
 * exp(mean logprob) is the geometric mean of the per-token probabilities, i.e.
 * "how sure was the recogniser, per word on average" — the closest thing to the
 * confidence score a dedicated STT service reports. Bands are deliberately
 * cautious: this drives a "check this transcript" warning, and a false reassurance
 * costs more than a needless nudge.
 */
export function confidenceFromLogprobs(
  logprobs: Array<{ logprob?: number }> | undefined,
): TranscribeConfidence | null {
  const values = (logprobs ?? [])
    .map((l) => l.logprob)
    .filter((l): l is number => typeof l === 'number' && Number.isFinite(l));
  if (values.length === 0) return null;

  const mean = values.reduce((sum, l) => sum + l, 0) / values.length;
  const score = Math.round(Math.min(100, Math.max(0, Math.exp(mean) * 100)));
  return { score, band: score >= 80 ? 'high' : score >= 55 ? 'medium' : 'low' };
}

async function speechToTextOpenAI(input: TranscribeAudioInput): Promise<RawTranscription> {
  const cfg = loadAiConfig();
  const client = await getOpenAI(cfg);
  const start = Date.now();

  const filename = input.mediaType === 'audio/webm' ? 'note.webm' : 'note.mp4';
  const file = await toFile(input.audio, filename, { type: input.mediaType });
  const language = sttLanguageOf(input.locale);

  try {
    const result = await client.audio.transcriptions.create({
      file,
      model: cfg.sttModel,
      // The vocabulary hint is where mis-heard botanical names get fixed most
      // cheaply — before the text exists, rather than by guessing afterwards.
      prompt: STT_VOCABULARY_PROMPT,
      response_format: 'json',
      temperature: 0,
      ...(language ? { language } : {}),
      ...(sttSupportsLogprobs(cfg.sttModel) ? { include: ['logprobs' as const] } : {}),
    });

    const text = result.text ?? '';
    logger.info('Plants STT call completed', {
      fn: 'transcribe_audio',
      model: cfg.sttModel,
      language: language ?? 'auto',
      durationSeconds: Number(input.durationSeconds.toFixed(1)),
      audioBytes: input.audio.length,
      characters: text.length, // never the transcript itself: that is user speech
      latencyMs: Date.now() - start,
    });

    return { text, confidence: confidenceFromLogprobs(result.logprobs) };
  } catch (err) {
    const status = (err as { status?: number }).status;
    logger.warn('Plants STT request failed', {
      fn: 'transcribe_audio',
      model: cfg.sttModel,
      status,
      error: (err as Error).message,
    });
    // A 4xx means the engine rejected this audio — the client's problem to fix by
    // re-recording (422), not something a retry will cure (502).
    if (status && status >= 400 && status < 500 && status !== 429) {
      throw new AiRefusalError();
    }
    throw new AiUpstreamError('Speech-to-text service unavailable');
  }
}

// ──────────────────────────── Mock provider ────────────────────────────

export type MockAiScript =
  | { kind: 'result'; value: unknown }
  | { kind: 'refusal' }
  | { kind: 'error' };

/**
 * Scripted outputs for the mock provider, consumed one per call (FIFO). Lets
 * tests drive refusal/upstream-failure/bad-data cases deterministically. When the
 * queue is empty the mock returns stable defaults per function.
 */
let mockQueue: MockAiScript[] = [];

/** Test helper — script the next mock outputs (FIFO). */
export function setMockAiScript(scripts: MockAiScript[]): void {
  mockQueue = [...scripts];
}

function mockCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity: {
      commonName: 'English lavender',
      alsoKnownAs: ['True lavender'],
      botanicalName: 'Lavandula angustifolia',
      genus: 'Lavandula',
      family: 'Lamiaceae',
      cultivar: "'Hidcote'",
    },
    certainty: { score: 88, band: 'very_high' },
    match: { score: 88, band: 'excellent' },
    headline: 'Compact aromatic shrub that thrives in hot, well-drained spots.',
    difficulty: 'Easy',
    plantType: 'shrub',
    lifecycle: 'perennial',
    foliageRetention: 'evergreen',
    growthRate: 'moderate',
    spreadHabit: 'clumping',
    size: {
      matureHeightCm: { min: 40, max: 60 },
      matureSpreadCm: { min: 45, max: 70 },
      spreadIndefinite: false,
      yearsToMature: 3,
      supportRequired: false,
      plantingSpacingCm: 45,
    },
    sun: {
      outdoor: 'full_sun',
      indoor: null,
      minDirectHours: 6,
      maxDirectHours: null,
      toleratesMiddaySun: true,
      note: 'Needs 6 h+ for strong flowering and scent.',
    },
    soil: {
      texturesTolerated: ['sandy', 'loam', 'chalky'],
      drainageTolerated: ['free_draining', 'average'],
      phTolerated: ['neutral', 'alkaline'],
      phPreferred: 'alkaline',
    },
    wateringNeed: 'low',
    safety: {
      toxicToCats: false,
      toxicToDogs: false,
      toxicToHumans: false,
      thorny: false,
      notes: null,
    },
    hardiness: {
      survivesWinterOutdoors: true,
      hardyToZone: '5b',
      borderline: false,
    },
    potSuitable: true,
    disambiguation: null,
    ...overrides,
  };
}

function mockIdentify(): unknown {
  return {
    outcome: 'identified',
    candidates: [
      mockCandidate(),
      mockCandidate({
        identity: {
          commonName: 'French lavender',
          alsoKnownAs: [],
          botanicalName: 'Lavandula stoechas',
          genus: 'Lavandula',
          family: 'Lamiaceae',
          cultivar: null,
        },
        certainty: { score: 61, band: 'high' },
        headline: 'Similar habit but with distinctive butterfly bracts.',
        disambiguation: 'A close-up of the flower head would separate these two.',
      }),
    ],
    guidance: null,
  };
}

function mockSuggest(): unknown {
  return {
    outcome: 'ok',
    candidates: [
      mockCandidate(),
      mockCandidate({
        identity: {
          commonName: 'Catmint',
          alsoKnownAs: ['Nepeta'],
          botanicalName: 'Nepeta racemosa',
          genus: 'Nepeta',
          family: 'Lamiaceae',
          cultivar: null,
        },
        match: { score: 74, band: 'good' },
        headline: 'Long-flowering, drought-tolerant and loved by bees.',
        plantType: 'perennial',
        foliageRetention: 'deciduous',
        size: {
          matureHeightCm: { min: 25, max: 45 },
          matureSpreadCm: { min: 40, max: 60 },
          spreadIndefinite: false,
          yearsToMature: 2,
          supportRequired: false,
          plantingSpacingCm: 40,
        },
      }),
    ],
    guidance: null,
  };
}

function mockProfile(): unknown {
  return {
    profile: {
      identity: {
        commonName: 'English lavender',
        alsoKnownAs: ['True lavender'],
        botanicalName: 'Lavandula angustifolia',
        genus: 'Lavandula',
        family: 'Lamiaceae',
        cultivar: null,
      },
      summary:
        'A compact evergreen sub-shrub grown for scented flowers and silver foliage. ' +
        'It wants sun and sharp drainage above all; the usual mistake is overwatering ' +
        'and rich soil, which makes it leggy and short-lived.',
      difficulty: 'Easy',
      plantType: 'shrub',
      lifecycle: 'perennial',
      foliageRetention: 'evergreen',
      growthRate: 'moderate',
      spreadHabit: 'clumping',
      size: {
        matureHeightCm: { min: 40, max: 60 },
        matureSpreadCm: { min: 45, max: 70 },
        spreadIndefinite: false,
        yearsToMature: 3,
        supportRequired: false,
        plantingSpacingCm: 45,
      },
      sun: {
        outdoor: 'full_sun',
        indoor: null,
        minDirectHours: 6,
        maxDirectHours: null,
        toleratesMiddaySun: true,
        note: 'Needs 6 h+ for strong flowering.',
      },
      soil: {
        texturesTolerated: ['sandy', 'loam', 'chalky'],
        drainageTolerated: ['free_draining', 'average'],
        phTolerated: ['neutral', 'alkaline'],
        phPreferred: 'alkaline',
        moisturePreferred: 'dry',
        waterloggingTolerance: 'none',
        phRange: { min: 6.5, max: 8 },
        pottingMix: 'standard',
        amendment: 'Mix in 30% horticultural grit for drainage.',
      },
      watering: {
        need: 'low',
        patternType: 'EVERY_N_DAYS',
        everyNDays: 14,
        timesPerWeek: null,
        winterFactor: 3,
        amount: 'moderate',
        method: 'soak_and_dry',
        checkBeforeWatering: 'Let the soil dry out completely first.',
        establishmentWeeks: 12,
        rainfallSufficientWhenEstablished: true,
      },
      humidity: { preferred: 'dry', toleratesDryAir: true, boost: null },
      temperature: { idealMinC: 10, idealMaxC: 30, survivalMinC: -18 },
      safety: {
        toxicToCats: false,
        toxicToDogs: false,
        toxicToHumans: false,
        thorny: false,
        notes: null,
      },
      exposure: { windTolerance: 'exposure_tolerant', saltTolerance: true },
      container: {
        potSuitable: true,
        minPot: { diameterCm: 30, depthCm: 30, volumeL: 20 },
        frostProofPotNeeded: true,
        repotEveryYears: 3,
        notes: 'Use a terracotta pot with extra grit; never let it stand in water.',
      },
      hardiness: {
        survivesWinterOutdoors: true,
        hardyToZone: '5b',
        borderline: false,
        needsCover: false,
        coverMethod: null,
        canOverwinterIndoors: null,
        overwintering: null,
      },
      flowering: { seasons: ['summer'], colors: ['purple', 'violet'], fragrant: true },
      pruning: {
        seasons: ['summer'],
        note: 'Trim by a third after flowering; never cut into old bare wood.',
      },
      plantingSeasons: ['spring', 'autumn'],
      edible: { parts: ['flowers'], harvestSeasons: ['summer'] },
      wildlifeValue: ['pollinators', 'butterflies'],
      companionNotes: 'Pairs well with roses, catmint and other dry-border perennials.',
      commonProblems: ['Root rot in wet winters', 'Woody, leggy growth if never pruned'],
    },
  };
}

/**
 * Deterministic interpret output. Branches on the description so tests can drive
 * both outcomes without scripting: a recognisable region resolves, anything with
 * no geographic content asks for one.
 */
function mockInterpret(input: InterpretLocationInput): unknown {
  // Answers from a previous round are part of what the model sees, so a region
  // supplied that way must resolve just as one in the original description does.
  const text = [input.description, ...(input.answers ?? []).map((a) => a.answer)]
    .join(' ')
    .toLowerCase();
  const indoor =
    input.setting === 'indoor' ||
    /window|room|indoor|kitchen|bathroom|conservatory|sill/.test(text);
  const hasRegion = /kaszub|california|poland|coast|scotland|kent|bavaria/.test(text);
  const hasTemps = /-?\d+\s*°?c/.test(text);

  if (input.scope === 'area') {
    return {
      outcome: 'resolved',
      setting: indoor ? 'indoor' : 'outdoor',
      confidence: 'medium',
      interpretation: indoor
        ? 'A shaded spot a couple of metres from the window.'
        : 'A shadier, more sheltered corner than the rest of the garden.',
      assumptions: ['Assumed roughly 2 hours of direct sun from "shady".'],
      conditions: null,
      placement: indoor
        ? {
            indoor: {
              windowDistance: '1_to_3m',
              directSunHours: 2,
              windowDirection: null,
              humidityLevel: null,
              humidityPercent: null,
            },
            outdoor: null,
          }
        : {
            indoor: null,
            outdoor: {
              directSunHours: 2,
              sunDirection: null,
              windOverride: 'sheltered',
              temperatureOffsetDirection: null,
              temperatureOffsetC: null,
              availableWidthCm: null,
              availableHeightCm: null,
            },
          },
      questions: [],
    };
  }

  if (indoor) {
    return {
      outcome: 'resolved',
      setting: 'indoor',
      confidence: 'medium',
      interpretation: 'A normally heated home with average indoor humidity.',
      assumptions: ['Assumed a heated living space.'],
      conditions: {
        regionName: null,
        hemisphere: null,
        indoor: { humidityLevel: 'average', humidityPercent: null, temperatureRegime: 'heated' },
        outdoor: null,
      },
      placement: null,
      questions: [],
    };
  }

  if (!hasRegion && !hasTemps) {
    // No geographic content: a climate zone would be invention, so ask.
    return {
      outcome: 'needs_refinement',
      setting: 'outdoor',
      confidence: 'low',
      interpretation: 'A sunny, windy garden, but the location is not yet known.',
      assumptions: ['Assumed full sun and habitual wind from the description.'],
      conditions: {
        regionName: null,
        hemisphere: null,
        indoor: null,
        outdoor: {
          climateZoneSystem: null,
          climateZone: null,
          winterMinC: null,
          summerMaxC: null,
          windExposure: 'windy',
          soilTexture: null,
          soilPh: null,
          drainage: null,
          floodsSeasonally: null,
          coastal: null,
        },
      },
      placement: null,
      questions: [
        {
          id: 'region',
          question: 'Roughly which area do you live in? A region or nearest town is enough.',
          why: 'It sets winter hardiness, which decides what survives outdoors.',
          answerType: 'text',
          options: [],
          targetField: 'conditions.outdoor.climateZone',
        },
      ],
    };
  }

  return {
    outcome: 'resolved',
    setting: 'outdoor',
    confidence: 'high',
    interpretation:
      'Kaszuby, northern Poland — cool humid continental, USDA 6b, winter minima near -18°C, ' +
      'humid and often windy near the Baltic.',
    assumptions: [
      'Derived USDA 6b from the region.',
      'Assumed sandy soil, typical of the area.',
    ],
    conditions: {
      regionName: 'Kaszuby, northern Poland',
      hemisphere: 'northern',
      indoor: null,
      outdoor: {
        climateZoneSystem: 'USDA',
        climateZone: '6b',
        winterMinC: -18,
        summerMaxC: 26,
        windExposure: 'windy',
        soilTexture: 'sandy',
        soilPh: 'acidic',
        drainage: 'free_draining',
        floodsSeasonally: false,
        coastal: false,
      },
    },
    placement: null,
    questions: [],
  };
}

function mockCarePlan(): CarePlanResponse {
  return {
    plan_summary:
      'Scheduled fortnightly watering through the growing season and a single post-flowering ' +
      'trim. Hemisphere was not provided, so a northern-hemisphere window is assumed.',
    reminders: [
      {
        category: 'watering',
        short_name: 'Water',
        description: 'Water deeply only once the soil has dried out; never leave it waterlogged.',
        pattern_type: 'EVERY_N_WEEKS',
        every_n_weeks: 2,
        times_per_week: null,
        start_month_day: '04-01',
        end_month_day: '09-30',
        time_of_day: '09:00',
      },
      {
        category: 'pruning',
        short_name: 'Trim after flowering',
        description: 'Trim by about a third once flowers fade; avoid cutting into old wood.',
        pattern_type: 'EVERY_N_WEEKS',
        every_n_weeks: 52,
        times_per_week: null,
        start_month_day: '08-01',
        end_month_day: '08-31',
        time_of_day: '09:00',
      },
    ],
  };
}

/** Stage 1 default: the brief's worked example, so the two stages line up. */
function mockSpeechToText(): RawTranscription {
  return {
    text: 'tall evergreen hedge for privacy north facing',
    confidence: { score: 88, band: 'high' },
  };
}

/**
 * Stage 2 default: echo the input back unchanged.
 *
 * That is the correct no-op for a repair stage — a mock that "improves" the text
 * would make the invention guards in normalizeTranscription untestable, since
 * every test would exercise the corrected path.
 */
function mockTranscribeNormalize(rawTranscript: string): TranscribeNormalizeResult {
  const text = rawTranscript.trim();
  if (!text) {
    return {
      transcript: null,
      usable: false,
      guidance: "I couldn't hear anything — try again closer to the microphone.",
      corrections: [],
    };
  }
  return { transcript: text, usable: true, guidance: null, corrections: [] };
}

function runMock<T>(defaultValue: T): T {
  const scripted = mockQueue.shift();
  if (!scripted) return defaultValue;
  if (scripted.kind === 'refusal') throw new AiRefusalError();
  if (scripted.kind === 'error') throw new AiUpstreamError('AI service unavailable');
  return scripted.value as T;
}

// ──────────────────────────── Logging helper ────────────────────────────

function logFiltering(fn: string, kept: number, stats: NormalizeStats): void {
  const total =
    stats.droppedBelowCertaintyFloor + stats.droppedByConstraint + stats.droppedAsDuplicate;
  if (total === 0) return;
  // Silent filtering is hard to debug, and these counts are how you tell a
  // prompt problem (many duplicates) from a user problem (many violations).
  logger.info('Plants AI candidates filtered', {
    fn,
    kept,
    belowCertaintyFloor: stats.droppedBelowCertaintyFloor,
    constraintViolations: stats.droppedByConstraint,
    duplicates: stats.droppedAsDuplicate,
  });
}

// ──────────────────────────── Public API ────────────────────────────

/** F1 — identify a plant the user HAS, from photo and/or description. */
export async function identifyPlant(input: IdentifyPlantInput): Promise<IdentifyResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockIdentify())
      : await structuredCallOpenAI<unknown>(
          'identify_plant',
          IDENTIFY_SYSTEM_PROMPT,
          'plant_identify_v4',
          IDENTIFY_SCHEMA,
          buildUserContent(buildIdentifyUserMessage(input), input.photoBase64, input.mediaType),
        );

  const { response, stats } = normalizeIdentifyResponse(raw, input.conditions?.setting);
  logFiltering('identify_plant', response.candidates.length, stats);
  return response;
}

/** F2 — recommend plants the user might WANT for a specific area. */
export async function suggestPlantsForArea(
  input: SuggestPlantsInput,
): Promise<SuggestResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockSuggest())
      : await structuredCallOpenAI<unknown>(
          'suggest_plants_for_area',
          SUGGEST_SYSTEM_PROMPT,
          'plant_suggest_v4',
          SUGGEST_SCHEMA,
          buildUserContent(buildSuggestUserMessage(input), input.photoBase64, input.mediaType),
        );

  const setting = settingOf(input.conditions, input.placement);
  const { response, stats } = normalizeSuggestResponse(raw, setting, input.constraints);
  logFiltering('suggest_plants_for_area', response.candidates.length, stats);
  return response;
}

/**
 * F4 — full care profile for one named plant in one location.
 *
 * Deliberately independent of identify/suggest: the result depends only on
 * (plant, setting, zone), which makes it cacheable across users rather than
 * regenerated per request.
 */
export async function getPlantProfile(
  input: PlantProfileInput,
): Promise<PlantProfileResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockProfile())
      : await structuredCallOpenAI<unknown>(
          'plant_profile',
          PLANT_PROFILE_SYSTEM_PROMPT,
          'plant_profile_v4',
          PLANT_PROFILE_SCHEMA,
          buildUserContent(buildPlantProfileUserMessage(input)),
        );

  const setting = settingOf(input.conditions, input.placement);
  return { schemaVersion: 4, profile: normalizePlantProfile(raw, setting) };
}

/**
 * F5 — turn a free-text description of a home, garden or spot into the
 * structured conditions the other endpoints consume.
 *
 * Cheap by comparison with the others (text-only, small schema), but the highest
 * leverage: `conditions` is what makes every later call accurate, and asking a
 * user to fill it in as a form is exactly the onboarding nobody completes.
 */
export async function interpretLocation(
  input: InterpretLocationInput,
): Promise<InterpretLocationResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock<unknown>(mockInterpret(input))
      : await structuredCallOpenAI<unknown>(
          'interpret_location',
          INTERPRET_LOCATION_SYSTEM_PROMPT,
          'interpret_location_v4',
          INTERPRET_LOCATION_SCHEMA,
          buildUserContent(buildInterpretLocationUserMessage(input)),
        );

  const response = normalizeInterpretResponse(
    raw,
    {
      scope: input.scope,
      settingHint: input.setting,
      generalSetting: input.generalConditions?.setting,
    },
    validatedConditionsOrNull,
    validatedPlacementOrNull,
  );

  if (response.outcome === 'needs_refinement') {
    logger.info('Location interpretation needs refinement', {
      scope: input.scope,
      setting: response.setting,
      questions: response.questions.map((q) => q.targetField),
    });
  }
  return response;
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

/**
 * F6 — a recorded voice note becomes text the user can edit.
 *
 * Two stages, because no chat model accepts audio:
 *   1. speech-to-text, biased with the app's plant vocabulary;
 *   2. a text-only rewrite that repairs mis-heard botanical names.
 *
 * Stage 2 is deliberately non-fatal. If the rewrite fails we already hold the
 * user's actual words, and returning them beats failing the request — the client
 * puts the result in an editable field, so a slightly rough transcript is a minor
 * inconvenience where a 502 loses the recording entirely.
 *
 * The audio itself is never persisted: it lives in the request buffer and is
 * dropped when this returns.
 */
export async function transcribeAudio(input: TranscribeAudioInput): Promise<TranscribeResponse> {
  const cfg = loadAiConfig();

  const raw =
    cfg.provider === 'mock'
      ? runMock<RawTranscription>(mockSpeechToText())
      : await speechToTextOpenAI(input);
  const rawText = (raw.text || '').trim();

  let draft: TranscribeNormalizeResult | null = null;
  try {
    draft =
      cfg.provider === 'mock'
        ? runMock<TranscribeNormalizeResult>(mockTranscribeNormalize(rawText))
        : await structuredCallOpenAI<TranscribeNormalizeResult>(
            'transcribe_normalize',
            TRANSCRIBE_SYSTEM_PROMPT,
            'transcribe_normalize_v4',
            TRANSCRIBE_NORMALIZE_SCHEMA,
            buildUserContent(
              buildTranscribeUserMessage({
                rawTranscript: rawText,
                locale: input.locale,
                purpose: input.purpose,
                durationSeconds: input.durationSeconds,
              }),
            ),
            cfg.transcribeNormalizeModel,
          );
  } catch (err) {
    logger.warn('Transcript normalisation failed, returning the verbatim transcript', {
      fn: 'transcribe_normalize',
      error: (err as Error).message,
    });
  }

  const { response, repairs, rejected } = normalizeTranscription(
    rawText,
    raw.confidence,
    draft,
    input.durationSeconds,
  );

  // Corrections are logged rather than returned: they are how prompt drift shows
  // up (a stage that starts rewriting whole sentences is visible here first).
  if (repairs.length || rejected) {
    logger.info('Transcript repaired', {
      fn: 'transcribe_audio',
      outcome: response.outcome,
      corrections: repairs,
      rewriteRejected: rejected,
    });
  }
  return response;
}

/** Test helper — clears the memoized client and scripted outputs. */
export function resetAiService(): void {
  openaiClient = null;
  clientKey = null;
  mockQueue = [];
}
