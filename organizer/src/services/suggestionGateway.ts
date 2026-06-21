/**
 * Suggestion gateway — provider-agnostic wrapper around the text LLM that
 * proposes complementary accessory items for an organizer item.
 *
 * The endpoint never talks to a model SDK directly; it calls suggest() here. The
 * concrete provider is selected by config.suggestions.provider so the model can
 * be swapped (or mocked in tests) without changing service/route code.
 *
 * Providers:
 *   - 'openai' : any OpenAI-compatible chat-completions endpoint with JSON mode.
 *                Defaults to the cheap gpt-5.4-nano model.
 *   - 'mock'   : deterministic, network-free provider for tests/local. Derives a
 *                stable set of suggestions from the request so behavior is
 *                assertable (and scriptable via setMockSuggestions).
 *
 * The gateway owns prompt construction, strict JSON parsing, and telemetry
 * (tokens, est. cost, latency). The service applies validation/filtering and
 * caps the count; this layer just asks for "up to N".
 */
import OpenAI from 'openai';
import { loadConfig, SuggestionConfig } from '../config';
import { logger } from '../config/logger';
import { ApiError } from '../errors';
import {
  AccessorySuggestionsRequest,
  NormalizedSummary,
  SuggestionQuery,
} from '../models/accessorySuggestions';
import { getOpenAiApiKey } from './openAiSecret';

export interface SuggestionInput {
  request: AccessorySuggestionsRequest;
  summary: NormalizedSummary;
  /** Upper bound on suggestions to request. */
  max: number;
}

export interface SuggestionTelemetry {
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  latencyMs: number;
  /** True when the response was malformed and we fell back to no suggestions. */
  fallback: boolean;
}

export interface SuggestionOutput {
  suggestions: SuggestionQuery[];
  telemetry: SuggestionTelemetry;
}

function systemPrompt(max: number): string {
  return [
    'You suggest complementary shopping items for a home-organizer app.',
    `Given one item, return up to ${max} obvious, popular, commonly purchased`,
    'complementary accessories, consumables, or maintenance parts for it.',
    'Return ONLY JSON: {"suggestions":[{"query":str,"kind":str,"reason":str}]}',
    'Rules:',
    '- Favor relevance over creativity; prefer obvious, frequently bought items.',
    '- Avoid rare, speculative, or niche items.',
    '- No duplicates or near-duplicates.',
    '- "query" is a short, search-friendly term (2-4 words), lowercase, no punctuation.',
    '- "kind" is one of: accessory, consumable, part.',
    '- "reason" is a short phrase explaining why it pairs with the item.',
    '- English only, targeting the US market.',
    `- Return at most ${max} suggestions; fewer is fine. Empty list if none fit.`,
  ].join('\n');
}

function userPrompt(input: SuggestionInput): string {
  const { request } = input;
  const lines = [`Item: ${request.itemName}`];
  if (request.brand) lines.push(`Brand: ${request.brand}`);
  if (request.category) lines.push(`Category: ${request.category}`);
  if (request.tags && request.tags.length) lines.push(`Tags: ${request.tags.join(', ')}`);
  return lines.join('\n');
}

function estimateCost(
  cfg: SuggestionConfig,
  promptTokens: number | null,
  completionTokens: number | null,
): number | null {
  if (promptTokens == null && completionTokens == null) return null;
  const inCost = ((promptTokens || 0) / 1_000_000) * cfg.inputCostPerMTok;
  const outCost = ((completionTokens || 0) / 1_000_000) * cfg.outputCostPerMTok;
  return Number((inCost + outCost).toFixed(8));
}

/**
 * Coerces arbitrary parsed JSON into a list of SuggestionQuery. Returns null
 * when the shape is unusable (caller falls back to no suggestions). Trimming,
 * de-duplication, and the count cap are applied by the service, not here.
 */
export function coerceSuggestions(parsed: unknown): SuggestionQuery[] | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const list = (parsed as Record<string, unknown>).suggestions;
  if (!Array.isArray(list)) return null;

  const out: SuggestionQuery[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    const query = typeof obj.query === 'string' ? obj.query.trim() : '';
    if (!query) continue;
    out.push({
      query,
      kind: typeof obj.kind === 'string' && obj.kind.trim() ? obj.kind.trim() : 'accessory',
      reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
    });
  }
  return out;
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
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

async function getOpenAI(cfg: SuggestionConfig): Promise<OpenAI> {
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

async function suggestOpenAI(
  input: SuggestionInput,
  cfg: SuggestionConfig,
): Promise<SuggestionOutput> {
  const client = await getOpenAI(cfg);
  const start = Date.now();

  let completion;
  try {
    completion = await client.chat.completions.create({
      model: cfg.model,
      max_completion_tokens: cfg.maxOutputTokens,
      reasoning_effort: cfg.reasoningEffort as 'low' | 'medium' | 'high',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt(input.max) },
        { role: 'user', content: userPrompt(input) },
      ],
    });
  } catch (err) {
    const status = (err as { status?: number }).status;
    logger.warn('Suggestion provider request failed', {
      provider: 'openai',
      model: cfg.model,
      status,
      error: (err as Error).message,
    });
    throw ApiError.upstream('Suggestion model request failed', {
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

  const coerced = coerceSuggestions(extractJson(text));
  const fallback = coerced === null;

  return {
    suggestions: coerced ?? [],
    telemetry: {
      provider: 'openai',
      model: cfg.model,
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostUsd: estimateCost(cfg, promptTokens, completionTokens),
      latencyMs,
      fallback,
    },
  };
}

// ──────────────────────────── Mock provider ─────────────────────────────────

/**
 * Optional scripted outputs for the mock provider, consumed one per call. Lets
 * tests drive empty/duplicate/oversized cases deterministically. When the queue
 * is empty the mock derives a stable set from the request.
 */
let mockQueue: SuggestionQuery[][] = [];

/** Test helper — script the next mock suggestion outputs (FIFO). */
export function setMockSuggestions(outputs: SuggestionQuery[][]): void {
  mockQueue = outputs.map((o) => o.map((s) => ({ ...s })));
}

function deriveMockSuggestions(input: SuggestionInput): SuggestionQuery[] {
  const { request, summary } = input;
  const out: SuggestionQuery[] = [];
  if (summary.brand) {
    out.push({
      query: `${summary.brand} battery`,
      kind: 'accessory',
      reason: 'common spare power source for this device',
    });
  }
  out.push({ query: 'screws', kind: 'consumable', reason: 'commonly used with this item' });
  const cat = summary.category || request.itemName.split(/\s+/)[0]?.toLowerCase() || 'tool';
  out.push({ query: `${cat} bits`, kind: 'accessory', reason: 'frequently bought together' });
  return out;
}

async function suggestMock(input: SuggestionInput): Promise<SuggestionOutput> {
  const scripted = mockQueue.shift();
  const suggestions = scripted ?? deriveMockSuggestions(input);
  return {
    suggestions,
    telemetry: {
      provider: 'mock',
      model: loadConfig().suggestions.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: 1,
      fallback: false,
    },
  };
}

/** Dispatches to the configured provider. */
export async function suggest(input: SuggestionInput): Promise<SuggestionOutput> {
  const cfg = loadConfig().suggestions;
  if (cfg.provider === 'mock') {
    return suggestMock(input);
  }
  if (cfg.provider === 'openai') {
    return suggestOpenAI(input, cfg);
  }
  logger.error('Unknown suggestion provider', { provider: cfg.provider });
  throw new Error(`Unknown suggestion provider: ${cfg.provider}`);
}

/** Test helper — clears the memoized client and scripted outputs. */
export function resetSuggestionGateway(): void {
  openaiClient = null;
  clientKey = null;
  mockQueue = [];
}
