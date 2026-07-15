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
 * Post-processing owned by this layer (defense for the client's occurrence
 * generator — see llm/types.ts):
 *   - candidates are score-clamped (0-100 int) and sorted best-first;
 *   - care-plan cadences are clamped (every_n_weeks >= 1, times_per_week 1-7,
 *     the unused field of the chosen pattern_type nulled out).
 */
import OpenAI from 'openai';
import { loadAiConfig, PlantsAiConfig } from '../config/ai';
import { logger } from '../config/logger';
import {
  CANDIDATES_SCHEMA,
  CARE_PLAN_SCHEMA,
} from '../llm/schemas';
import {
  buildCarePlanUserMessage,
  buildIdentifyUserMessage,
  buildSuggestUserMessage,
  CARE_PLAN_SYSTEM_PROMPT,
  IDENTIFY_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
} from '../llm/prompts';
import {
  CandidatesResponse,
  CarePlanInput,
  CarePlanReminder,
  CarePlanResponse,
  IdentifyPlantInput,
  PlantAISuggestion,
  SuggestPlantsInput,
} from '../llm/types';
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

// ──────────────────────────── Post-processing ────────────────────────────

function clampScore(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  return Math.min(100, Math.max(0, Math.round(v)));
}

/** Clamps matchScores into 0-100 integers and sorts candidates best-first. */
export function normalizeCandidates(response: CandidatesResponse): CandidatesResponse {
  const candidates = (response.candidates || [])
    .map((c: PlantAISuggestion) => ({ ...c, matchScore: clampScore(c.matchScore) }))
    .sort((a, b) => b.matchScore - a.matchScore);
  return { candidates };
}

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

const MOCK_CANDIDATE: PlantAISuggestion = {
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
};

function mockCandidates(): CandidatesResponse {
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
export async function identifyPlant(input: IdentifyPlantInput): Promise<CandidatesResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock(mockCandidates())
      : await structuredCallOpenAI<CandidatesResponse>(
          'identify_plant',
          IDENTIFY_SYSTEM_PROMPT,
          'plant_candidates',
          CANDIDATES_SCHEMA,
          buildUserContent(buildIdentifyUserMessage(input), input.photoBase64, input.mediaType),
        );
  return normalizeCandidates(raw);
}

/** F2 — recommend plants the user might WANT for a specific area. */
export async function suggestPlantsForArea(
  input: SuggestPlantsInput,
): Promise<CandidatesResponse> {
  const cfg = loadAiConfig();
  const raw =
    cfg.provider === 'mock'
      ? runMock(mockCandidates())
      : await structuredCallOpenAI<CandidatesResponse>(
          'suggest_plants_for_area',
          SUGGEST_SYSTEM_PROMPT,
          'plant_candidates',
          CANDIDATES_SCHEMA,
          buildUserContent(buildSuggestUserMessage(input), input.photoBase64, input.mediaType),
        );
  return normalizeCandidates(raw);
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
