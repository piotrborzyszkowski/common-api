/**
 * NoSQL cache for generated accessory-suggestion sets.
 *
 * Single DynamoDB table (organizer_accessory_suggestions), keyed:
 *   PK = "FP#<fingerprintHash>"
 *
 * A record holds the accepted suggestion *queries* (labels + URLs are derived
 * deterministically at response time, so changing the affiliate tag or label
 * format never requires a cache rebuild), plus the normalized summary and
 * generation metadata for debugging.
 *
 * Expiry is enforced two ways for defense in depth:
 *   - `expiresAt` (epoch seconds) drives DynamoDB TTL for automatic GC, and
 *   - the read path treats a past `expiresAt` as a miss, so an entry the TTL
 *     sweeper hasn't reaped yet is still regenerated on demand.
 *
 * All operations are best-effort from the caller's perspective: a read failure
 * degrades to a cache miss (regenerate) and a write failure still returns the
 * freshly generated result — caching must never fail the request.
 */
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { dynamoDb, SUGGESTIONS_TABLE } from '../config/dynamodb';
import { logger } from '../config/logger';
import { NormalizedSummary, SuggestionQuery } from '../models/accessorySuggestions';

export interface CachedSuggestionSet {
  PK: string;
  fingerprintHash: string;
  /** Human-readable normalized inputs that produced the fingerprint. */
  summary: NormalizedSummary;
  /** Accepted suggestion queries (validated + capped before storage). */
  suggestions: SuggestionQuery[];
  source: 'llm';
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  createdAt: string;
  lastUsedAt: string;
  /** Epoch SECONDS for DynamoDB TTL. */
  expiresAt: number;
}

function pk(fingerprintHash: string): string {
  return `FP#${fingerprintHash}`;
}

export interface StoreInput {
  fingerprintHash: string;
  summary: NormalizedSummary;
  suggestions: SuggestionQuery[];
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  ttlDays: number;
}

export interface CacheReadResult {
  /** The live (non-expired) entry, or null when absent/expired/unreadable. */
  entry: CachedSuggestionSet | null;
  /** True when an entry existed but was past its TTL (→ caller does a refresh). */
  expired: boolean;
}

/**
 * Reads a cached set, distinguishing a live hit, an expired entry (so the caller
 * can record a `cache_refresh`), and a genuine miss/error. The caller
 * regenerates for everything except a live hit.
 */
export async function getCachedSuggestions(fingerprintHash: string): Promise<CacheReadResult> {
  try {
    const out = await dynamoDb.send(
      new GetCommand({ TableName: SUGGESTIONS_TABLE, Key: { PK: pk(fingerprintHash) } }),
    );
    const item = out.Item as CachedSuggestionSet | undefined;
    if (!item) return { entry: null, expired: false };
    if (typeof item.expiresAt === 'number' && item.expiresAt * 1000 <= Date.now()) {
      return { entry: null, expired: true }; // past TTL, not yet GC'd → refresh
    }
    return { entry: item, expired: false };
  } catch (err) {
    logger.warn('Could not read cached accessory suggestions; treating as miss', {
      table: SUGGESTIONS_TABLE,
      error: (err as Error).message,
    });
    return { entry: null, expired: false };
  }
}

/** Writes (or overwrites) a generated suggestion set with a fresh TTL. */
export async function putCachedSuggestions(input: StoreInput): Promise<void> {
  const now = new Date();
  const record: CachedSuggestionSet = {
    PK: pk(input.fingerprintHash),
    fingerprintHash: input.fingerprintHash,
    summary: input.summary,
    suggestions: input.suggestions,
    source: 'llm',
    provider: input.provider,
    model: input.model,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    totalTokens: input.totalTokens,
    estimatedCostUsd: input.estimatedCostUsd,
    createdAt: now.toISOString(),
    lastUsedAt: now.toISOString(),
    expiresAt: Math.floor(now.getTime() / 1000) + input.ttlDays * 24 * 60 * 60,
  };
  try {
    await dynamoDb.send(new PutCommand({ TableName: SUGGESTIONS_TABLE, Item: record }));
  } catch (err) {
    // Best-effort: a write failure must not fail the response.
    logger.warn('Could not persist accessory suggestions', {
      table: SUGGESTIONS_TABLE,
      error: (err as Error).message,
    });
  }
}

/** Bumps lastUsedAt on a cache hit (best-effort, fire-and-forget friendly). */
export async function touchCachedSuggestions(fingerprintHash: string): Promise<void> {
  try {
    await dynamoDb.send(
      new UpdateCommand({
        TableName: SUGGESTIONS_TABLE,
        Key: { PK: pk(fingerprintHash) },
        UpdateExpression: 'SET #lastUsedAt = :now',
        ExpressionAttributeNames: { '#lastUsedAt': 'lastUsedAt' },
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }),
    );
  } catch (err) {
    logger.warn('Could not update lastUsedAt for cached suggestions', {
      error: (err as Error).message,
    });
  }
}
