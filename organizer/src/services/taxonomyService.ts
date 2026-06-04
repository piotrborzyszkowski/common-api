/**
 * Taxonomy persistence + retrieval for recognition reuse.
 *
 * Stores categories and tags the recognition flow has produced, together with
 * how often each value has been returned and when it was first/last seen, so
 * the model can be steered toward reusing existing labels instead of inventing
 * fresh ones every time.
 *
 * Single DynamoDB table (organizer_taxonomy), keyed:
 *   PK = "KIND#<category|tag>"   SK = "VALUE#<normalizedKey>"
 *
 * Two GSIs over the same partition let us answer the two candidate queries
 * cheaply without scans:
 *   - byCount   (hash PK, range count)      → "N most common"
 *   - byRecency (hash PK, range createdAt)   → "N most recently added"
 *
 * Normalization (see normalizeValue) maps near-duplicates to a shared key so
 * the taxonomy doesn't explode with trivial variants ("Books", "books ",
 * "BOOKS!" → "books"). The first-seen original casing is kept as displayValue.
 */
import {
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { dynamoDb, TAXONOMY_TABLE } from '../config/dynamodb';
import { loadConfig } from '../config';
import { logger } from '../config/logger';

export type TaxonomyKind = 'category' | 'tag';

export const GSI_BY_COUNT = 'byCount';
export const GSI_BY_RECENCY = 'byRecency';

export interface TaxonomyItem {
  kind: TaxonomyKind;
  /** Original casing of the first value that mapped to this key. */
  displayValue: string;
  normalizedKey: string;
  count: number;
  createdAt: string;
  lastSeenAt: string;
}

export interface CandidateSet {
  categories: string[];
  tags: string[];
}

function pk(kind: TaxonomyKind): string {
  return `KIND#${kind}`;
}

function sk(normalizedKey: string): string {
  return `VALUE#${normalizedKey}`;
}

/**
 * Normalization rules — keep deliberately conservative so we merge obvious
 * duplicates without collapsing genuinely distinct values:
 *   - Unicode NFKC, lowercase
 *   - trim, collapse internal whitespace to single spaces
 *   - strip leading/trailing punctuation
 */
export function normalizeValue(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .trim();
}

/** Records one occurrence of a value, creating it or bumping its count. */
export async function recordValue(kind: TaxonomyKind, rawValue: string): Promise<void> {
  const normalizedKey = normalizeValue(rawValue);
  if (!normalizedKey) return; // ignore empty / punctuation-only values

  const now = new Date().toISOString();
  const displayValue = rawValue.trim();

  await dynamoDb.send(
    new UpdateCommand({
      TableName: TAXONOMY_TABLE,
      Key: { PK: pk(kind), SK: sk(normalizedKey) },
      UpdateExpression: [
        'SET #kind = :kind',
        '#normalizedKey = :normalizedKey',
        '#displayValue = if_not_exists(#displayValue, :displayValue)',
        '#createdAt = if_not_exists(#createdAt, :now)',
        '#lastSeenAt = :now',
        '#count = if_not_exists(#count, :zero) + :one',
      ].join(', '),
      ExpressionAttributeNames: {
        '#kind': 'kind',
        '#normalizedKey': 'normalizedKey',
        '#displayValue': 'displayValue',
        '#createdAt': 'createdAt',
        '#lastSeenAt': 'lastSeenAt',
        '#count': 'count',
      },
      ExpressionAttributeValues: {
        ':kind': kind,
        ':normalizedKey': normalizedKey,
        ':displayValue': displayValue,
        ':now': now,
        ':zero': 0,
        ':one': 1,
      },
    }),
  );
}

/** Records a full recognition result's category + tags in one logical write. */
export async function recordRecognition(
  category: string | null,
  tags: string[],
): Promise<void> {
  const writes: Promise<void>[] = [];
  if (category) writes.push(recordValue('category', category));
  for (const tag of tags) writes.push(recordValue('tag', tag));

  // Best-effort: taxonomy bookkeeping must never fail the recognition response.
  const results = await Promise.allSettled(writes);
  for (const r of results) {
    if (r.status === 'rejected') {
      logger.warn('Failed to persist taxonomy value', { error: String(r.reason) });
    }
  }
}

async function queryValues(
  kind: TaxonomyKind,
  indexName: string,
  limit: number,
): Promise<TaxonomyItem[]> {
  if (limit <= 0) return [];
  const out = await dynamoDb.send(
    new QueryCommand({
      TableName: TAXONOMY_TABLE,
      IndexName: indexName,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': pk(kind) },
      ScanIndexForward: false, // highest count / most recent first
      Limit: limit,
    }),
  );
  return (out.Items || []) as TaxonomyItem[];
}

/**
 * Returns the deduplicated union of the N most common and M most recently
 * added values for a kind, preserving display casing. "Most common" entries
 * are listed first; recent-only entries are appended.
 */
export async function getCandidates(
  kind: TaxonomyKind,
  topLimit: number,
  recentLimit: number,
): Promise<string[]> {
  const [common, recent] = await Promise.all([
    queryValues(kind, GSI_BY_COUNT, topLimit),
    queryValues(kind, GSI_BY_RECENCY, recentLimit),
  ]);

  const seen = new Set<string>();
  const merged: string[] = [];

  for (const item of [...common, ...recent]) {
    if (seen.has(item.normalizedKey)) continue;
    seen.add(item.normalizedKey);
    merged.push(item.displayValue);
  }

  return merged;
}

/** Convenience: candidate sets for both kinds, using configured limits.
 *
 * Best-effort: the taxonomy only *improves* the prompt (it steers reuse), so a
 * read failure — a missing table, or no DynamoDB at all in local dev — must not
 * break recognition. On failure we log and fall back to empty candidate sets;
 * the model simply gets no reuse hints for that call.
 */
export async function getCandidateSets(): Promise<CandidateSet> {
  const { taxonomy } = loadConfig();
  try {
    const [categories, tags] = await Promise.all([
      getCandidates('category', taxonomy.topCategories, taxonomy.recentCategories),
      getCandidates('tag', taxonomy.topTags, taxonomy.recentTags),
    ]);
    return { categories, tags };
  } catch (err) {
    logger.warn('Could not load taxonomy candidates; proceeding without reuse hints', {
      table: TAXONOMY_TABLE,
      error: (err as Error).message,
    });
    return { categories: [], tags: [] };
  }
}

/** Reads a single value's record (used by tests / future moderation tools). */
export async function getValue(
  kind: TaxonomyKind,
  rawValue: string,
): Promise<TaxonomyItem | null> {
  const normalizedKey = normalizeValue(rawValue);
  if (!normalizedKey) return null;
  const out = await dynamoDb.send(
    new GetCommand({ TableName: TAXONOMY_TABLE, Key: { PK: pk(kind), SK: sk(normalizedKey) } }),
  );
  return (out.Item as TaxonomyItem) || null;
}
