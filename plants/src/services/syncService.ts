/**
 * Cloud backup & sync — the per-user change feed behind /v2/sync.
 *
 * ## The model
 *
 * Every user has one monotonically increasing counter, `head`, stored on a
 * single `SYNC#META` item. Each accepted change stamps the next value onto the
 * entity it touched, so "what changed since v41" is answerable with one
 * predicate. Deletes are soft (`deleted: true` plus a fresh version) so they
 * travel like any other change.
 *
 * An entity appears in the feed **once, at its latest version** — the feed is
 * self-compacting, and clients never replay intermediate edits.
 *
 * ## Why these two rules matter
 *
 * 1. **head only ever moves inside a transaction that also writes the
 *    entities.** That makes `head` a watermark a client can trust: if the
 *    server says head=44, every change up to 44 is already durable and
 *    readable. Bumping the counter first would open a window where a second
 *    device reads head=44, receives nothing for 43–44, and marks itself synced
 *    through 44 — losing those changes permanently.
 *
 * 2. **A push is accepted only when the client's `lastSyncedVersion` equals
 *    `head`.** One device is then guaranteed a contiguous block of versions
 *    above everything it has already seen, so it can advance its watermark to
 *    the new head. If another device moved head in the meantime, the push is
 *    refused and the caller pulls first — that single rule is what makes two
 *    devices on one account safe, and it costs single-device users nothing.
 *
 * Reads use a strongly consistent Query of the user's partition filtered on
 * `version`, deliberately *not* a GSI: a global secondary index is only
 * eventually consistent, so an index that lags by one item while `head`
 * already counts it would let a client skip that item forever. A user
 * partition is small (one household's garden), so the filtered read is cheap;
 * see docs/SYNC_BACKUP_DESIGN.md for the scaling escape hatch.
 */
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  BatchWriteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { dynamoDb, MAIN_TABLE } from '../config/dynamodb';
import { logger } from '../config/logger';
import {
  dataFromLegacyItem,
  isReservedSkPrefix,
  serverStateFor,
  projectionFor,
  skPrefixToType,
  typeToSkPrefix,
} from './syncTypes';

// ──────────────────────────── Keys & types ────────────────────────────

export const SYNC_META_SK = 'SYNC#META';

export const syncKeys = {
  meta: (userId: string) => ({ PK: `USER#${userId}`, SK: SYNC_META_SK }),
  entity: (userId: string, type: string, entityId: string) => ({
    PK: `USER#${userId}`,
    SK: `${typeToSkPrefix(type)}#${entityId}`,
  }),
};

export interface SyncMeta {
  head: number;
  /**
   * Tombstones at or below this version may have been pruned, so a client
   * asking for changes since an older version can no longer be told what was
   * deleted and must re-seed.
   */
  oldestRetainedVersion: number;
  createdAt: string;
  lastCheckinAt?: string;
  adoptedCount?: number;
}

/** A change pushed by a client. */
export interface InboundChange {
  type: string;
  id: string;
  deleted?: boolean;
  schemaVersion?: number;
  data?: Record<string, unknown>;
}

/** A change sent to a client. */
export interface OutboundChange {
  type: string;
  id: string;
  version: number;
  deleted: boolean;
  schemaVersion?: number;
  data?: Record<string, unknown>;
  serverState?: Record<string, unknown>;
  syncedAt?: string;
}

export interface PullPage {
  head: number;
  changes: OutboundChange[];
  /** Present when more changes remain; pass it back as `since`. */
  nextSince?: number;
}

export type PushResult =
  | { status: 'applied'; head: number; applied: Array<{ type: string; id: string; version: number }> }
  | { status: 'behind' };

/**
 * A single write in a transaction, in the shape TransactWriteCommand expects.
 * Only the two forms this service produces are modelled.
 */
export interface VersionedWrite {
  Put?: { TableName: string; Item: Record<string, unknown> };
  Update?: {
    TableName: string;
    Key: Record<string, unknown>;
    UpdateExpression: string;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: Record<string, unknown>;
  };
}

/**
 * Guard on the partition read. A garden's worth of entities is orders of
 * magnitude below this; hitting it means an assumption broke, and returning a
 * partial page would silently advance a client past unread changes.
 */
const MAX_PARTITION_ITEMS = 20000;

// ──────────────────────────── Errors ────────────────────────────

/**
 * The client's watermark cannot be served: it is ahead of ours (restored
 * backup) or older than our tombstone retention. Either way it must re-seed
 * from a full pull.
 */
export class ReseedRequiredError extends Error {
  constructor(
    message: string,
    readonly head: number,
  ) {
    super(message);
    this.name = 'ReseedRequiredError';
  }
}

/** A TransactWriteItems cancelled because our `head` condition failed. */
function isConditionalCancellation(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (e?.name === 'ConditionalCheckFailedException') return true;
  if (e?.name !== 'TransactionCanceledException') return false;
  return (e.CancellationReasons || []).some((r) => r?.Code === 'ConditionalCheckFailed');
}

// ──────────────────────────── Meta ────────────────────────────

export async function getSyncMeta(userId: string): Promise<SyncMeta | null> {
  const result = await dynamoDb.send(
    new GetCommand({ TableName: MAIN_TABLE, Key: syncKeys.meta(userId), ConsistentRead: true }),
  );
  if (!result.Item) return null;
  const item = result.Item as Record<string, unknown>;
  return {
    head: (item.head as number) ?? 0,
    oldestRetainedVersion: (item.oldestRetainedVersion as number) ?? 0,
    createdAt: item.createdAt as string,
    lastCheckinAt: item.lastCheckinAt as string | undefined,
    adoptedCount: item.adoptedCount as number | undefined,
  };
}

/**
 * First check-in for a user: adopt anything they created through the pre-sync
 * CRUD routes so their existing garden reaches the new device instead of
 * silently staying behind, then publish the meta item.
 */
export async function ensureSyncMeta(userId: string): Promise<SyncMeta> {
  const existing = await getSyncMeta(userId);
  if (existing) return existing;

  const adopted = await adoptLegacyEntities(userId);
  const now = new Date().toISOString();
  const meta: SyncMeta = {
    head: adopted,
    oldestRetainedVersion: 0,
    createdAt: now,
    adoptedCount: adopted,
  };

  try {
    await dynamoDb.send(
      new PutCommand({
        TableName: MAIN_TABLE,
        Item: { ...syncKeys.meta(userId), ...meta },
        ConditionExpression: 'attribute_not_exists(SK)',
      }),
    );
    if (adopted > 0) {
      logger.info('sync adopted pre-sync entities', { userId, adopted });
    }
    return meta;
  } catch (err) {
    if (!isConditionalCancellation(err)) throw err;
    // Another check-in initialised us first. Adoption is deterministic, so both
    // runs produced the same versions — just use the winner's meta.
    const winner = await getSyncMeta(userId);
    if (!winner) throw err;
    return winner;
  }
}

/**
 * Stamps versions onto the user's pre-sync items, ordered by creation so the
 * feed reads chronologically. Deterministic: two concurrent first check-ins
 * assign identical versions.
 */
async function adoptLegacyEntities(userId: string): Promise<number> {
  const items = await queryPartition(userId);
  const candidates = items
    .filter((item) => {
      if (item.version !== undefined) return false;
      const sk = item.SK as string;
      const hash = sk.indexOf('#');
      const prefix = hash === -1 ? sk : sk.slice(0, hash);
      return !isReservedSkPrefix(prefix) && hash !== -1;
    })
    .sort((a, b) => {
      const aCreated = (a.createdAt as string) || '';
      const bCreated = (b.createdAt as string) || '';
      if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
      return (a.SK as string) < (b.SK as string) ? -1 : 1;
    });

  if (candidates.length === 0) return 0;

  const now = new Date().toISOString();
  const stamped = candidates.map((item, index) => ({
    ...item,
    entityType: skPrefixToType((item.SK as string).slice(0, (item.SK as string).indexOf('#'))),
    version: index + 1,
    syncedAt: now,
  }));

  for (let i = 0; i < stamped.length; i += 25) {
    const chunk = stamped.slice(i, i + 25);
    await dynamoDb.send(
      new BatchWriteCommand({
        RequestItems: { [MAIN_TABLE]: chunk.map((Item) => ({ PutRequest: { Item } })) },
      }),
    );
  }

  return stamped.length;
}

// ──────────────────────────── Reads ────────────────────────────

async function queryPartition(userId: string, versionedOnly = false): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const result = await dynamoDb.send(
      new QueryCommand({
        TableName: MAIN_TABLE,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `USER#${userId}` },
        ...(versionedOnly
          ? {
              FilterExpression: 'attribute_exists(#v)',
              ExpressionAttributeNames: { '#v': 'version' },
            }
          : {}),
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((result.Items || []) as Record<string, unknown>[]));
    startKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;

    if (items.length > MAX_PARTITION_ITEMS) {
      throw new Error(`sync partition for user exceeds ${MAX_PARTITION_ITEMS} items`);
    }
  } while (startKey);

  return items;
}

function toOutbound(item: Record<string, unknown>): OutboundChange {
  const sk = item.SK as string;
  const type =
    (item.entityType as string) || skPrefixToType(sk.slice(0, sk.indexOf('#')));
  const id = sk.slice(sk.indexOf('#') + 1);
  const deleted = item.deleted === true;

  const change: OutboundChange = {
    type,
    id,
    version: item.version as number,
    deleted,
    syncedAt: item.syncedAt as string | undefined,
  };

  if (item.schemaVersion !== undefined) {
    change.schemaVersion = item.schemaVersion as number;
  }

  if (!deleted) {
    // Top-level projected attributes win over the envelope: a pre-sync CRUD
    // write updates only those, and after a sync push the two are identical.
    change.data = {
      ...((item.data as Record<string, unknown>) || {}),
      ...dataFromLegacyItem(type, item),
    };
    const serverState = serverStateFor(type, item);
    if (serverState) change.serverState = serverState;
  }

  return change;
}

/**
 * Everything the user changed after `since`, oldest first.
 *
 * Meta is read *before* the entities on purpose. The returned `head` must never
 * exceed what the entity read could see; reading it afterwards could report a
 * head whose entities this query missed, and the client would skip them.
 */
export async function pullChanges(userId: string, since: number, limit: number): Promise<PullPage> {
  const meta = await getSyncMeta(userId);
  const head = meta?.head ?? 0;

  const items = await queryPartition(userId, true);
  const changed = items
    .filter((item) => (item.version as number) > since)
    .sort((a, b) => (a.version as number) - (b.version as number));

  const page = changed.slice(0, limit);
  const hasMore = changed.length > page.length;

  return {
    head,
    changes: page.map(toOutbound),
    ...(hasMore ? { nextSince: page[page.length - 1].version as number } : {}),
  };
}

// ──────────────────────────── Writes ────────────────────────────

/**
 * Advances head to `newHead`, but only if it still reads `expectedHead`. This
 * condition is the whole concurrency story: whoever wins the race publishes
 * their block of versions, and the loser is told to pull first.
 */
function metaBump(userId: string, newHead: number, expectedHead: number): VersionedWrite {
  return {
    Update: {
      TableName: MAIN_TABLE,
      Key: syncKeys.meta(userId),
      UpdateExpression: 'SET #head = :new, #lastCheckinAt = :now',
      ConditionExpression: '#head = :expected',
      ExpressionAttributeNames: { '#head': 'head', '#lastCheckinAt': 'lastCheckinAt' },
      ExpressionAttributeValues: {
        ':new': newHead,
        ':expected': expectedHead,
        ':now': new Date().toISOString(),
      },
    },
  };
}

/**
 * Upsert (or tombstone) one entity at `version`. An Update rather than a Put:
 * a Put would erase server-owned attributes the client does not echo back,
 * such as the AI analysis on a plant.
 */
function buildEntityWrite(
  userId: string,
  change: InboundChange,
  version: number,
  now: string,
): VersionedWrite {
  const sets: string[] = [];
  const removes: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};

  const set = (attr: string, value: unknown): void => {
    names[`#${attr}`] = attr;
    values[`:${attr}`] = value;
    sets.push(`#${attr} = :${attr}`);
  };
  const remove = (attr: string): void => {
    names[`#${attr}`] = attr;
    removes.push(`#${attr}`);
  };

  const deleted = change.deleted === true;

  set('entityType', change.type);
  set('version', version);
  set('syncedAt', now);

  if (deleted) {
    set('deleted', true);
    set('deletedAt', now);
  } else {
    // Pushing a live entity over a tombstone restores it.
    remove('deleted');
    remove('deletedAt');
  }

  if (change.data !== undefined) set('data', change.data);
  if (change.schemaVersion !== undefined) set('schemaVersion', change.schemaVersion);

  // A tombstone with no payload must not wipe the projection — the content is
  // what makes an undelete possible.
  if (change.data !== undefined || !deleted) {
    for (const [attr, value] of Object.entries(
      projectionFor(change.type, change.id, userId, change.data, deleted),
    )) {
      if (value === undefined) remove(attr);
      else set(attr, value);
    }
  } else {
    const archived = projectionFor(change.type, change.id, userId, undefined, true).isArchived;
    if (archived !== undefined) set('isArchived', archived);
  }

  const clauses = [`SET ${sets.join(', ')}`];
  if (removes.length > 0) clauses.push(`REMOVE ${removes.join(', ')}`);

  return {
    Update: {
      TableName: MAIN_TABLE,
      Key: syncKeys.entity(userId, change.type, change.id),
      UpdateExpression: clauses.join(' '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

/**
 * Applies a push, or reports that the client is behind.
 *
 * `lastSyncedVersion` must equal the current head — the caller checks that too,
 * but the condition on the meta write is what actually enforces it, so two
 * devices racing cannot both claim the same block of versions.
 */
export async function applyPush(
  userId: string,
  lastSyncedVersion: number,
  changes: InboundChange[],
): Promise<PushResult> {
  if (changes.length === 0) {
    return { status: 'applied', head: lastSyncedVersion, applied: [] };
  }

  const now = new Date().toISOString();
  const applied = changes.map((change, index) => ({
    type: change.type,
    id: change.id,
    version: lastSyncedVersion + 1 + index,
  }));

  const writes: VersionedWrite[] = changes.map((change, index) =>
    buildEntityWrite(userId, change, lastSyncedVersion + 1 + index, now),
  );
  const newHead = lastSyncedVersion + changes.length;
  writes.push(metaBump(userId, newHead, lastSyncedVersion));

  try {
    await dynamoDb.send(new TransactWriteCommand({ TransactItems: writes }));
  } catch (err) {
    if (isConditionalCancellation(err)) return { status: 'behind' };
    throw err;
  }

  return { status: 'applied', head: newHead, applied };
}

/**
 * Runs a write from the pre-sync CRUD routes so it enters the change feed.
 *
 * Without this, a REST write would be invisible to every synced device and the
 * two write paths would silently diverge. Users who have never synced have no
 * meta item and are written exactly as before, unversioned; their first
 * check-in adopts the result.
 */
export async function commitVersionedWrite(
  userId: string,
  build: (version: number | null) => VersionedWrite[],
): Promise<void> {
  const meta = await getSyncMeta(userId);

  if (!meta) {
    for (const write of build(null)) {
      await sendSingle(write);
    }
    return;
  }

  let expectedHead = meta.head;
  for (let attempt = 0; attempt < 4; attempt++) {
    const version = expectedHead + 1;
    const writes = [...build(version), metaBump(userId, version, expectedHead)];

    try {
      await dynamoDb.send(new TransactWriteCommand({ TransactItems: writes }));
      return;
    } catch (err) {
      if (!isConditionalCancellation(err)) throw err;
      const fresh = await getSyncMeta(userId);
      expectedHead = fresh?.head ?? 0;
    }
  }

  throw new Error('could not allocate a sync version: head contention');
}

async function sendSingle(write: VersionedWrite): Promise<void> {
  if (write.Put) {
    await dynamoDb.send(new PutCommand(write.Put));
    return;
  }
  if (write.Update) {
    await dynamoDb.send(new UpdateCommand(write.Update));
  }
}

/** Validates the client's watermark against what the feed can still serve. */
export function assertWatermarkServable(meta: SyncMeta, lastSyncedVersion: number): void {
  if (lastSyncedVersion > meta.head) {
    throw new ReseedRequiredError(
      'lastSyncedVersion is ahead of the server; re-seed from a full pull',
      meta.head,
    );
  }
  if (lastSyncedVersion > 0 && lastSyncedVersion < meta.oldestRetainedVersion) {
    throw new ReseedRequiredError(
      'lastSyncedVersion predates our deletion history; re-seed from a full pull',
      meta.head,
    );
  }
}

// ──────────────────────────── Maintenance ────────────────────────────

/**
 * Drops tombstones older than the retention window and records how far the
 * deletion history now reaches, so a client that was offline longer than that
 * is told to re-seed rather than quietly keeping entities we forgot were
 * deleted. Not scheduled yet — see docs/SYNC_BACKUP_DESIGN.md phase 3.
 */
export async function pruneTombstones(
  userId: string,
  retentionDays: number,
  now = new Date(),
): Promise<{ pruned: number; oldestRetainedVersion: number }> {
  const cutoff = new Date(now.getTime() - retentionDays * 86400000).toISOString();
  const items = await queryPartition(userId, true);

  const expired = items.filter(
    (item) => item.deleted === true && typeof item.deletedAt === 'string' && item.deletedAt < cutoff,
  );
  if (expired.length === 0) {
    const meta = await getSyncMeta(userId);
    return { pruned: 0, oldestRetainedVersion: meta?.oldestRetainedVersion ?? 0 };
  }

  for (let i = 0; i < expired.length; i += 25) {
    const chunk = expired.slice(i, i + 25);
    await dynamoDb.send(
      new BatchWriteCommand({
        RequestItems: {
          [MAIN_TABLE]: chunk.map((item) => ({
            DeleteRequest: { Key: { PK: item.PK, SK: item.SK } },
          })),
        },
      }),
    );
  }

  const highestPruned = Math.max(...expired.map((item) => item.version as number));

  // The floor only ever moves forward: a concurrent prune that already set a
  // higher value must win, or a client could be told its watermark is servable
  // when the tombstones proving otherwise are gone.
  let published = highestPruned;
  try {
    const result = await dynamoDb.send(
      new UpdateCommand({
        TableName: MAIN_TABLE,
        Key: syncKeys.meta(userId),
        UpdateExpression: 'SET #oldest = :v',
        ConditionExpression:
          'attribute_exists(SK) AND (attribute_not_exists(#oldest) OR #oldest < :v)',
        ExpressionAttributeNames: { '#oldest': 'oldestRetainedVersion' },
        ExpressionAttributeValues: { ':v': highestPruned },
        ReturnValues: 'ALL_NEW',
      }),
    );
    published = (result.Attributes?.oldestRetainedVersion as number) ?? highestPruned;
  } catch (err) {
    if (!isConditionalCancellation(err)) throw err;
    const meta = await getSyncMeta(userId);
    published = meta?.oldestRetainedVersion ?? highestPruned;
  }

  logger.info('sync pruned tombstones', { userId, pruned: expired.length, highestPruned });
  return { pruned: expired.length, oldestRetainedVersion: published };
}
