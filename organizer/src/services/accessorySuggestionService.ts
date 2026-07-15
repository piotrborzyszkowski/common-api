/**
 * Accessory-suggestion orchestration — ties the feature together:
 *   normalize request → fingerprint → cache lookup → (on miss/expired) call LLM
 *   → validate/filter/cap → persist → derive {label,url} → return + telemetry.
 *
 * Keeping this in one service means the HTTP route stays thin and the pipeline
 * is unit-testable without Express. The feature-flag gate lives in the route;
 * by the time we get here suggestion generation is authorized to run.
 *
 * Cache outcomes are distinguished for observability:
 *   - cache_hit     : a live (non-expired) entry was reused; no LLM call.
 *   - cache_miss    : no entry existed; generated + stored.
 *   - cache_refresh : an entry existed but had expired (TTL); regenerated + overwritten.
 */
import { loadConfig } from '../config';
import { logger } from '../config/logger';
import {
  AccessorySuggestionsRequest,
  AccessorySuggestionsResponse,
  SuggestionItem,
  SuggestionQuery,
  buildAmazonSearchUrl,
  buildLabel,
  buildNormalizedSummary,
  fingerprintHash,
} from '../models/accessorySuggestions';
import { normalizeValue } from './taxonomyService';
import { suggest } from './suggestionGateway';
import {
  getCachedSuggestions,
  putCachedSuggestions,
  touchCachedSuggestions,
} from './suggestionStore';
import * as metrics from './metrics';

export type CacheOutcome = 'cache_hit' | 'cache_miss' | 'cache_refresh';

const MAX_QUERY_LEN = 60;

/**
 * Validates and de-duplicates raw LLM suggestions:
 *   - trims; drops empty / punctuation-only / over-long queries,
 *   - de-duplicates on the normalized query (so "Screws" and "screws " collapse),
 *   - caps the list at `max`.
 * Returns the accepted list plus the number dropped (for telemetry).
 */
export function filterSuggestions(
  raw: SuggestionQuery[],
  max: number,
): { accepted: SuggestionQuery[]; dropped: number } {
  const accepted: SuggestionQuery[] = [];
  const seen = new Set<string>();
  let dropped = 0;

  for (const s of raw) {
    const query = (s.query || '').trim();
    const key = normalizeValue(query);
    if (!query || !key || query.length > MAX_QUERY_LEN || seen.has(key)) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    accepted.push({ ...s, query });
    if (accepted.length >= max) break;
  }
  // Anything beyond the cap that we never inspected also counts as dropped.
  const remaining = raw.length - accepted.length - dropped;
  return { accepted, dropped: dropped + Math.max(0, remaining) };
}

/** Derives the client-facing {label,url} items from accepted suggestion queries. */
function toItems(suggestions: SuggestionQuery[]): SuggestionItem[] {
  const { amazonSearchBase, affiliateTag } = loadConfig().suggestions;
  return suggestions.map((s) => ({
    label: buildLabel(s.query),
    url: buildAmazonSearchUrl(s.query, amazonSearchBase, affiliateTag),
  }));
}

export async function generateAccessorySuggestions(
  req: AccessorySuggestionsRequest,
): Promise<AccessorySuggestionsResponse> {
  const { suggestions: cfg } = loadConfig();
  const startedAt = Date.now();

  const summary = buildNormalizedSummary(req);
  const fpHash = fingerprintHash(summary);

  metrics.increment('accessory.requests.started', { provider: cfg.provider });

  // 1. Cache lookup. A live entry short-circuits the LLM entirely.
  const { entry, expired } = await getCachedSuggestions(fpHash);
  if (entry) {
    const items = toItems(entry.suggestions);
    void touchCachedSuggestions(fpHash);
    emitTelemetry({
      outcome: 'cache_hit',
      fpHash,
      provider: entry.provider,
      model: entry.model,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      estimatedCostUsd: 0,
      droppedCount: 0,
      itemCount: items.length,
      startedAt,
    });
    return { items };
  }

  // 2. Miss or expired → generate. An expired entry is a refresh (the store
  //    overwrite below replaces it with a fresh TTL); a genuine absence is a miss.
  const outcome: CacheOutcome = expired ? 'cache_refresh' : 'cache_miss';
  const llm = await suggest({ request: req, summary, max: cfg.maxSuggestions });
  const { accepted, dropped } = filterSuggestions(llm.suggestions, cfg.maxSuggestions);

  // 3. Persist before returning, but ONLY a non-empty set (best-effort; never
  //    fails the response). A malformed model response (fallback) or a run that
  //    yields zero usable items must NOT be cached — otherwise a transient
  //    failure would poison the fingerprint for the full TTL and keep returning
  //    an empty list. Empty results are cheap to recompute and self-heal.
  const persisted = accepted.length > 0;
  if (persisted) {
    await putCachedSuggestions({
      fingerprintHash: fpHash,
      summary,
      suggestions: accepted,
      provider: llm.telemetry.provider,
      model: llm.telemetry.model,
      promptTokens: llm.telemetry.promptTokens,
      completionTokens: llm.telemetry.completionTokens,
      totalTokens: llm.telemetry.totalTokens,
      estimatedCostUsd: llm.telemetry.estimatedCostUsd,
      ttlDays: cfg.cacheTtlDays,
    });
  }

  const items = toItems(accepted);
  emitTelemetry({
    outcome,
    fpHash,
    provider: llm.telemetry.provider,
    model: llm.telemetry.model,
    promptTokens: llm.telemetry.promptTokens,
    completionTokens: llm.telemetry.completionTokens,
    totalTokens: llm.telemetry.totalTokens,
    estimatedCostUsd: llm.telemetry.estimatedCostUsd,
    droppedCount: dropped,
    itemCount: items.length,
    fallback: llm.telemetry.fallback,
    persisted,
    startedAt,
  });

  return { items };
}

interface TelemetryInput {
  outcome: CacheOutcome;
  fpHash: string;
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  droppedCount: number;
  itemCount: number;
  fallback?: boolean;
  /** Whether the generated set was written to the cache (false for empty/failed). */
  persisted?: boolean;
  startedAt: number;
}

/** Emits the rich log line + Datadog series for one suggestion request. */
function emitTelemetry(t: TelemetryInput): void {
  const latencyMs = Date.now() - t.startedAt;
  const tags = { provider: t.provider, model: t.model, outcome: t.outcome };

  logger.info('accessory_suggestions_complete', {
    outcome: t.outcome,
    fingerprintHash: t.fpHash,
    provider: t.provider,
    model: t.model,
    promptTokens: t.promptTokens,
    completionTokens: t.completionTokens,
    totalTokens: t.totalTokens,
    estimatedCostUsd: t.estimatedCostUsd,
    droppedCount: t.droppedCount,
    itemCount: t.itemCount,
    fallback: t.fallback ?? false,
    persisted: t.persisted ?? true,
    latencyMs,
  });

  metrics.increment('accessory.cache', { provider: t.provider, result: t.outcome });
  metrics.increment('accessory.requests.completed', tags);
  metrics.distribution('accessory.latency', latencyMs, tags);
  metrics.distribution('accessory.suggestions.count', t.itemCount, tags);
  if (t.droppedCount > 0) {
    metrics.increment('accessory.validation.dropped', tags, t.droppedCount);
  }
  if (t.totalTokens != null) {
    metrics.distribution('accessory.tokens.total', t.totalTokens, tags);
  }
  if (t.estimatedCostUsd != null) {
    metrics.distribution('accessory.cost_usd', t.estimatedCostUsd, tags);
  }
}
