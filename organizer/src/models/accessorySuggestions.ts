/**
 * Request/response contracts + deterministic helpers for the organizer
 * accessory-suggestions endpoint (POST /v1/organizer/accessory-suggestions).
 *
 * Hand-written validators (no schema library) to stay proportionate with the
 * rest of common-api. The public response is intentionally minimal — only
 * `{ label, url }` per item; internal query/source/telemetry stay in logs.
 */
import crypto from 'crypto';
import { ApiError } from '../errors';
import { normalizeValue } from '../services/taxonomyService';

/** v1 request fields. Only `itemName` is required; the rest sharpen the result. */
export interface AccessorySuggestionsRequest {
  itemName: string;
  brand?: string;
  category?: string;
  tags?: string[];
  /** Reserved for future label/search localization (English-only in v1). */
  locale?: string;
  /** Reserved for future market routing (US Amazon assumed in v1). */
  marketplace?: string;
}

/** A single complementary item as proposed by the LLM (internal shape). */
export interface SuggestionQuery {
  /** Short, search-friendly term, e.g. "dewalt battery". */
  query: string;
  /** Coarse classification, e.g. "accessory" | "consumable" | "part". */
  kind: string;
  /** One-line rationale (kept server-side only). */
  reason: string;
}

/** A single client-facing suggestion. */
export interface SuggestionItem {
  label: string;
  url: string;
}

export interface AccessorySuggestionsResponse {
  items: SuggestionItem[];
}

/**
 * The normalized inputs used to build the cache fingerprint, kept on the cached
 * record so a stored entry is self-describing / debuggable.
 */
export interface NormalizedSummary {
  itemName: string;
  brand: string | null;
  category: string | null;
  tags: string[];
}

const MAX_TAGS = 20;
const MAX_FIELD_LEN = 200;

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw ApiError.badRequest(`"${field}" must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_FIELD_LEN) {
    throw ApiError.badRequest(`"${field}" exceeds ${MAX_FIELD_LEN} characters`);
  }
  return trimmed;
}

/** Validates the request body and returns the normalized request. */
export function parseAccessorySuggestionsRequest(body: unknown): AccessorySuggestionsRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw ApiError.badRequest('Request body must be a JSON object');
  }
  const obj = body as Record<string, unknown>;

  const itemName = optionalString(obj.itemName, 'itemName');
  if (!itemName) {
    throw ApiError.badRequest('"itemName" is required');
  }

  let tags: string[] | undefined;
  if (obj.tags !== undefined && obj.tags !== null) {
    if (!Array.isArray(obj.tags)) {
      throw ApiError.badRequest('"tags" must be an array of strings');
    }
    if (obj.tags.length > MAX_TAGS) {
      throw ApiError.badRequest(`"tags" may contain at most ${MAX_TAGS} entries`);
    }
    const cleaned: string[] = [];
    for (const t of obj.tags) {
      if (typeof t !== 'string') {
        throw ApiError.badRequest('"tags" must be an array of strings');
      }
      const trimmed = t.trim();
      if (trimmed) cleaned.push(trimmed.slice(0, MAX_FIELD_LEN));
    }
    tags = cleaned;
  }

  return {
    itemName,
    brand: optionalString(obj.brand, 'brand'),
    category: optionalString(obj.category, 'category'),
    tags,
    locale: optionalString(obj.locale, 'locale'),
    marketplace: optionalString(obj.marketplace, 'marketplace'),
  };
}

/**
 * Builds the normalized summary used both as the human-readable cache record and
 * as the basis for the fingerprint. Tags are normalized, de-duplicated, and
 * sorted so tag order never changes the cache key.
 */
export function buildNormalizedSummary(req: AccessorySuggestionsRequest): NormalizedSummary {
  const tagKeys = new Set<string>();
  for (const t of req.tags || []) {
    const n = normalizeValue(t);
    if (n) tagKeys.add(n);
  }
  return {
    itemName: normalizeValue(req.itemName),
    brand: req.brand ? normalizeValue(req.brand) || null : null,
    category: req.category ? normalizeValue(req.category) || null : null,
    tags: [...tagKeys].sort(),
  };
}

/** Stable string form of the fingerprint inputs (also handy for logs). */
export function fingerprintString(summary: NormalizedSummary): string {
  return [
    `name:${summary.itemName}`,
    `brand:${summary.brand ?? ''}`,
    `category:${summary.category ?? ''}`,
    `tags:${summary.tags.join(',')}`,
  ].join('|');
}

/** Short, stable, non-reversible hash of the fingerprint — the cache key + safe log id. */
export function fingerprintHash(summary: NormalizedSummary): string {
  return crypto.createHash('sha256').update(fingerprintString(summary)).digest('hex').slice(0, 32);
}

/**
 * Deterministic client CTA label for a query. v1 format: `Need {query}?`,
 * preserving the query's casing.
 */
export function buildLabel(query: string): string {
  return `Need ${query}?`;
}

/**
 * Builds a US Amazon search URL for a query. The affiliate `tag` param is added
 * only when an affiliate id is configured; otherwise a plain search URL is
 * returned. Spaces encode as `+` (Amazon search convention).
 */
export function buildAmazonSearchUrl(
  query: string,
  amazonSearchBase: string,
  affiliateTag: string,
): string {
  const params = new URLSearchParams({ k: query });
  if (affiliateTag) params.set('tag', affiliateTag);
  return `${amazonSearchBase}?${params.toString()}`;
}
