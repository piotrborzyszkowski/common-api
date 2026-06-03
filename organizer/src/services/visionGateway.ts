/**
 * Vision gateway — provider-agnostic wrapper around the recognition model.
 *
 * The endpoint never talks to a model SDK directly; it calls recognize() here.
 * The concrete provider is selected by config.vision.provider so the model can
 * be swapped (or mocked in tests) without changing endpoint code.
 *
 * Providers:
 *   - 'openai' : any OpenAI-compatible chat-completions endpoint with vision +
 *                JSON mode. Defaults to the cheap gpt-5.4-nano model.
 *   - 'mock'   : deterministic, network-free provider for tests/local. Echoes a
 *                candidate when available so taxonomy-reuse behavior is testable.
 *
 * The gateway is responsible for prompt construction (steering toward existing
 * candidates), strict JSON parsing, and emitting telemetry (tokens, est. cost,
 * latency, certainty). Endpoint code applies the certainty threshold + fallback.
 */
import OpenAI from 'openai';
import { loadConfig, VisionConfig } from '../config';
import { logger } from '../config/logger';
import { ApiError } from '../errors';
import { RecognitionResult, RecognitionTelemetry } from '../models/recognition';
import { CandidateSet } from './taxonomyService';
import { getOpenAiApiKey } from './openAiSecret';

export interface VisionInput {
  imageBase64: string;
  mimeType: string;
  candidates: CandidateSet;
}

export interface VisionOutput {
  result: RecognitionResult;
  telemetry: RecognitionTelemetry;
}

const SYSTEM_PROMPT = [
  'You identify a single physical object in a photo for a home organizer app.',
  'Return ONLY JSON matching this schema:',
  '{',
  '  "recognized": boolean,        // false if no clear single object',
  '  "suggestedName": string|null, // short human name, e.g. "Phillips screwdriver"',
  '  "category": string|null,      // ONE broad category',
  '  "tags": string[],             // 0 to 5 highly distinctive tags (see rules)',
  '  "certainty": number           // your confidence 0..1',
  '}',
  'Rules:',
  '- Prefer reusing a value from the provided existing categories/tags when it',
  '  reasonably fits. Only invent a new value when none fits.',
  '- category is a single broad value; lowercase, no duplicates.',
  'Tag quality is the priority. Judge every tag RELATIVE TO THE CATEGORY: a good',
  'tag distinguishes THIS item from other items in the same category.',
  '- Keep a tag only if it narrows down which item this is within its category.',
  '  Ask: "do most things in this category also have this trait?" If yes, it adds',
  '  nothing — drop it.',
  '  Examples: category "vehicles" + "black" -> bad (most vehicles can be black);',
  '  "vehicles" + "vintage" -> ok (splits vehicles into a real subset).',
  '  category "drill" + "cordless"/"battery" -> good (real distinguishing axis);',
  '  "drill" + "yellow" -> bad (color says nothing useful about the drill).',
  '- Bare colors and vague adjectives ("nice", "old", "classic") are almost never',
  '  good tags because they rarely narrow down within a category. Omit them unless',
  '  the trait is genuinely defining for that category.',
  '- Quality over quantity: 0-5 tags, FEWER is better than padding. Do NOT emit 5',
  '  if only 2 actually narrow things down.',
  '- tags: lowercase, no duplicates, most distinctive first.',
  '- If you cannot recognize a clear object, set recognized=false and certainty low.',
].join('\n');

function buildUserPrompt(candidates: CandidateSet): string {
  const cats = candidates.categories.length
    ? candidates.categories.join(', ')
    : '(none yet)';
  const tags = candidates.tags.length ? candidates.tags.join(', ') : '(none yet)';
  return [
    'Existing categories (reuse when fitting):',
    cats,
    '',
    'Existing tags (reuse when fitting):',
    tags,
    '',
    'Identify the main object in the image. Return only highly distinctive tags',
    '(0-5, fewer is fine) — skip generic colors/adjectives. Respond with the JSON',
    'object only.',
  ].join('\n');
}

function estimateCost(
  cfg: VisionConfig,
  promptTokens: number | null,
  completionTokens: number | null,
): number | null {
  if (promptTokens == null && completionTokens == null) return null;
  const inCost = ((promptTokens || 0) / 1_000_000) * cfg.inputCostPerMTok;
  const outCost = ((completionTokens || 0) / 1_000_000) * cfg.outputCostPerMTok;
  return Number((inCost + outCost).toFixed(8));
}

/**
 * Coerces arbitrary parsed JSON into a valid RecognitionResult, clamping and
 * trimming fields. Returns null when the shape is unusable (caller falls back).
 */
export function coerceResult(parsed: unknown, maxTags: number): RecognitionResult | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;

  const certaintyRaw = typeof obj.certainty === 'number' ? obj.certainty : Number(obj.certainty);
  const certainty = Number.isFinite(certaintyRaw)
    ? Math.min(1, Math.max(0, certaintyRaw))
    : 0;

  const recognized = obj.recognized === true || obj.recognized === 'true';

  const suggestedName =
    typeof obj.suggestedName === 'string' && obj.suggestedName.trim()
      ? obj.suggestedName.trim()
      : null;

  const category =
    typeof obj.category === 'string' && obj.category.trim() ? obj.category.trim() : null;

  let tags: string[] = [];
  if (Array.isArray(obj.tags)) {
    const seen = new Set<string>();
    for (const t of obj.tags) {
      if (typeof t !== 'string') continue;
      const cleaned = t.trim();
      const key = cleaned.toLowerCase();
      if (!cleaned || seen.has(key)) continue;
      seen.add(key);
      tags.push(cleaned);
      if (tags.length >= maxTags) break;
    }
  }

  return { recognized, suggestedName, category, tags, certainty };
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Models sometimes wrap JSON in prose / code fences — grab the first object.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

// ──────────────────────────── OpenAI-compatible provider ────────────────────

let openaiClient: OpenAI | null = null;
let clientKey: string | null = null;

/**
 * Builds (and memoizes) the OpenAI client. The API key is resolved at runtime
 * from AWS Secrets Manager (or the local-dev env fallback) via getOpenAiApiKey,
 * never read from a static config baked into the image. The client is rebuilt
 * if the resolved key changes (e.g. after a rotation refreshes the cache).
 */
async function getOpenAI(cfg: VisionConfig): Promise<OpenAI> {
  const apiKey = await getOpenAiApiKey();
  if (!openaiClient || clientKey !== apiKey) {
    openaiClient = new OpenAI({
      apiKey,
      ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    });
    clientKey = apiKey;
  }
  return openaiClient;
}

async function recognizeOpenAI(input: VisionInput, cfg: VisionConfig): Promise<VisionOutput> {
  const client = await getOpenAI(cfg);
  const start = Date.now();

  let completion;
  try {
    completion = await client.chat.completions.create({
      model: cfg.model,
      // Newer OpenAI models (gpt-5.x and later) reject `max_tokens` and require
      // `max_completion_tokens`. The SDK types still allow both.
      max_completion_tokens: cfg.maxOutputTokens,
      // Simple image classification needs no chain-of-thought; 'minimal' keeps
      // the model fast/cheap and stops reasoning from consuming the output
      // budget. Older models without reasoning support ignore this field.
      // Cast: the pinned SDK's ReasoningEffort type predates values like 'none'
      // and 'xhigh' that the API accepts.
      reasoning_effort: cfg.reasoningEffort as 'low' | 'medium' | 'high',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: buildUserPrompt(input.candidates) },
            {
              type: 'image_url',
              image_url: { url: `data:${input.mimeType};base64,${input.imageBase64}` },
            },
          ],
        },
      ],
    });
  } catch (err) {
    // Surface provider failures (quota/rate limit/bad request/etc.) as a clear
    // upstream error rather than a generic 500 that looks like our bug.
    const status = (err as { status?: number }).status;
    logger.warn('Vision provider request failed', {
      provider: 'openai',
      model: cfg.model,
      status,
      error: (err as Error).message,
    });
    throw ApiError.upstream('Vision model request failed', {
      status,
      providerMessage: (err as Error).message,
    });
  }

  const latencyMs = Date.now() - start;
  const text = completion.choices[0]?.message?.content || '';
  const usage = completion.usage;
  const promptTokens = usage?.prompt_tokens ?? null;
  const completionTokens = usage?.completion_tokens ?? null;
  const totalTokens = usage?.total_tokens ?? null;

  const cfgMaxTags = loadConfig().maxTags;
  const coerced = coerceResult(extractJson(text), cfgMaxTags);
  const fallback = coerced === null;
  const result =
    coerced ?? {
      recognized: false,
      suggestedName: null,
      category: null,
      tags: [],
      certainty: 0,
    };

  return {
    result,
    telemetry: {
      provider: 'openai',
      model: cfg.model,
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostUsd: estimateCost(cfg, promptTokens, completionTokens),
      latencyMs,
      certainty: result.certainty,
      fallback,
    },
  };
}

// ──────────────────────────── Mock provider ─────────────────────────────────

async function recognizeMock(input: VisionInput, cfg: VisionConfig): Promise<VisionOutput> {
  // Deterministic: reuse the first existing candidate when present so tests can
  // assert taxonomy-reuse; otherwise emit a stable new value.
  const category = input.candidates.categories[0] || 'miscellaneous';
  const tag = input.candidates.tags[0] || 'unsorted';

  const result: RecognitionResult = {
    recognized: true,
    suggestedName: 'Mock Object',
    category,
    tags: [tag, 'mock'].slice(0, loadConfig().maxTags),
    certainty: 0.9,
  };

  return {
    result,
    telemetry: {
      provider: 'mock',
      model: cfg.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: 1,
      certainty: result.certainty,
      fallback: false,
    },
  };
}

/** Dispatches to the configured provider. */
export async function recognize(input: VisionInput): Promise<VisionOutput> {
  const cfg = loadConfig().vision;
  if (cfg.provider === 'mock') {
    return recognizeMock(input, cfg);
  }
  if (cfg.provider === 'openai') {
    return recognizeOpenAI(input, cfg);
  }
  logger.error('Unknown vision provider', { provider: cfg.provider });
  throw new Error(`Unknown vision provider: ${cfg.provider}`);
}

/** Test helper — clears the memoized client. */
export function resetVisionClient(): void {
  openaiClient = null;
  clientKey = null;
}
