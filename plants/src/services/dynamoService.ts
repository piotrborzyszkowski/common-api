import { v4 as uuidv4 } from 'uuid';
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { dynamoDb, MAIN_TABLE, AI_PENDING_TABLE } from '../config/dynamodb';
import { commitVersionedWrite } from './syncService';

// ──────────────────────────── Key helpers ────────────────────────────

export const keys = {
  userProfile: (userId: string) => ({ PK: `USER#${userId}`, SK: 'PROFILE' }),
  area: (userId: string, areaId: string) => ({ PK: `USER#${userId}`, SK: `AREA#${areaId}` }),
  plant: (userId: string, plantId: string) => ({ PK: `USER#${userId}`, SK: `PLANT#${plantId}` }),
  subscription: (userId: string) => ({ PK: `USER#${userId}`, SK: 'SUBSCRIPTION#CURRENT' }),
  quota: (userId: string, resource: string, day: string) => ({
    PK: `USER#${userId}`,
    SK: `QUOTA#${resource}#${day}`,
  }),
  catalogSpecies: (speciesId: string) => ({ PK: 'CATALOG#SPECIES', SK: `SPECIES#${speciesId}` }),
  pendingAi: (userId: string, plantId: string) => ({
    PK: `USER#${userId}`,
    SK: `PENDING_AI#${plantId}`,
  }),
};

// ──────────────────────────── Sync bookkeeping ────────────────────────────

/**
 * The CRUD routes below predate /v2/sync. If they wrote without a version, a
 * REST edit would be invisible to every synced device and the two write paths
 * would drift apart — so each write runs through commitVersionedWrite, which
 * allocates the next version and bumps the user's head in the same
 * transaction. Users who have never synced have no head to bump and are
 * written exactly as before (`version === null`); their first check-in adopts
 * whatever they already had.
 */
interface UpdateSpec {
  UpdateExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
}

function withSyncAttrs(
  spec: UpdateSpec,
  entityType: string,
  version: number | null,
  now: string,
): UpdateSpec {
  if (version === null) return spec;
  return {
    UpdateExpression: `${spec.UpdateExpression}, #syncVersion = :syncVersion, #syncEntityType = :syncEntityType, #syncedAt = :syncedAt`,
    ExpressionAttributeNames: {
      ...spec.ExpressionAttributeNames,
      '#syncVersion': 'version',
      '#syncEntityType': 'entityType',
      '#syncedAt': 'syncedAt',
    },
    ExpressionAttributeValues: {
      ...spec.ExpressionAttributeValues,
      ':syncVersion': version,
      ':syncEntityType': entityType,
      ':syncedAt': now,
    },
  };
}

function withSyncFields(
  item: Record<string, unknown>,
  entityType: string,
  version: number | null,
  now: string,
): Record<string, unknown> {
  if (version === null) return item;
  return { ...item, version, entityType, syncedAt: now };
}

// ──────────────────────────── User Profile ────────────────────────────

export interface UserProfile {
  userId: string;
  email?: string;
  createdAt: string;
  updatedAt: string;
}

export async function getOrCreateUserProfile(userId: string, email?: string): Promise<UserProfile> {
  const key = keys.userProfile(userId);
  const result = await dynamoDb.send(new GetCommand({ TableName: MAIN_TABLE, Key: key }));

  if (result.Item) {
    return result.Item as UserProfile;
  }

  const now = new Date().toISOString();
  const profile: UserProfile & Record<string, unknown> = {
    ...key,
    userId,
    email,
    createdAt: now,
    updatedAt: now,
  };

  await dynamoDb.send(new PutCommand({ TableName: MAIN_TABLE, Item: profile }));
  return profile;
}

// ──────────────────────────── Areas ────────────────────────────

export interface AreaItem {
  areaId: string;
  userId: string;
  name: string;
  description?: string;
  location?: string;
  soilType?: string;
  phMin?: number;
  phMax?: number;
  lightCondition?: string;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function createArea(
  userId: string,
  data: Omit<AreaItem, 'areaId' | 'userId' | 'isArchived' | 'createdAt' | 'updatedAt'>,
): Promise<AreaItem> {
  const areaId = uuidv4();
  const now = new Date().toISOString();
  const item = {
    ...keys.area(userId, areaId),
    areaId,
    userId,
    ...data,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  await commitVersionedWrite(userId, (version) => [
    { Put: { TableName: MAIN_TABLE, Item: withSyncFields(item, 'area', version, now) } },
  ]);
  return item as AreaItem;
}

export async function getArea(userId: string, areaId: string): Promise<AreaItem | null> {
  const result = await dynamoDb.send(
    new GetCommand({ TableName: MAIN_TABLE, Key: keys.area(userId, areaId) }),
  );
  return (result.Item as AreaItem) || null;
}

export async function listAreas(userId: string, includeArchived = false): Promise<AreaItem[]> {
  // Soft-deleted entities are tombstones for the sync feed, not rows this API
  // should keep serving.
  const filters = ['attribute_not_exists(#deleted)'];
  const values: Record<string, unknown> = { ':pk': `USER#${userId}`, ':sk': 'AREA#' };

  if (!includeArchived) {
    filters.push('isArchived = :archived');
    values[':archived'] = false;
  }

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: MAIN_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: values,
      FilterExpression: filters.join(' AND '),
      ExpressionAttributeNames: { '#deleted': 'deleted' },
    }),
  );
  return (result.Items || []) as AreaItem[];
}

export async function updateArea(
  userId: string,
  areaId: string,
  updates: Partial<Pick<AreaItem, 'name' | 'description' | 'location' | 'soilType' | 'phMin' | 'phMax' | 'lightCondition'>>,
): Promise<AreaItem | null> {
  const existing = await getArea(userId, areaId);
  if (!existing) return null;

  const expressions: string[] = ['#updatedAt = :updatedAt'];
  const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
  const values: Record<string, unknown> = { ':updatedAt': new Date().toISOString() };

  const allowedFields = ['name', 'description', 'location', 'soilType', 'phMin', 'phMax', 'lightCondition'];
  for (const field of allowedFields) {
    if ((updates as Record<string, unknown>)[field] !== undefined) {
      expressions.push(`#${field} = :${field}`);
      names[`#${field}`] = field;
      values[`:${field}`] = (updates as Record<string, unknown>)[field];
    }
  }

  // TransactWriteItems returns no attributes, so the updated item is re-read
  // rather than taken from ReturnValues.
  const now = values[':updatedAt'] as string;
  await commitVersionedWrite(userId, (version) => [
    {
      Update: {
        TableName: MAIN_TABLE,
        Key: keys.area(userId, areaId),
        ...withSyncAttrs(
          {
            UpdateExpression: `SET ${expressions.join(', ')}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
          'area',
          version,
          now,
        ),
      },
    },
  ]);

  return getArea(userId, areaId);
}

export async function archiveArea(userId: string, areaId: string): Promise<AreaItem | null> {
  const existing = await getArea(userId, areaId);
  if (!existing) return null;

  const now = new Date().toISOString();
  await commitVersionedWrite(userId, (version) => [
    {
      Update: {
        TableName: MAIN_TABLE,
        Key: keys.area(userId, areaId),
        ...withSyncAttrs(
          {
            UpdateExpression: 'SET isArchived = :val, #updatedAt = :now',
            ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
            ExpressionAttributeValues: { ':val': true, ':now': now },
          },
          'area',
          version,
          now,
        ),
      },
    },
  ]);

  return getArea(userId, areaId);
}

// ──────────────────────────── Plants ────────────────────────────

export interface PlantState {
  condition: string; // healthy | stressed | dead | unknown
  since: string;
  summary?: string;
  ai?: {
    updatedAt: string;
    recognitionStatus: string;
    species?: Array<{ name: string; confidencePct: number }>;
    actions?: Array<{ code: string; label: string }>;
  };
}

export interface PlantItem {
  plantId: string;
  userId: string;
  areaId?: string;
  nickname: string;
  speciesId?: string;
  notes?: string;
  status: 'planned' | 'planted' | 'removed';
  isArchived: boolean;
  state?: PlantState;
  plantedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export async function createPlant(
  userId: string,
  data: Pick<PlantItem, 'nickname'> & Partial<Pick<PlantItem, 'notes' | 'speciesId' | 'areaId' | 'status'>>,
): Promise<PlantItem> {
  const plantId = uuidv4();
  const now = new Date().toISOString();
  const item = {
    ...keys.plant(userId, plantId),
    plantId,
    userId,
    nickname: data.nickname,
    notes: data.notes,
    speciesId: data.speciesId,
    areaId: data.areaId,
    status: data.status || 'planned',
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  await commitVersionedWrite(userId, (version) => [
    { Put: { TableName: MAIN_TABLE, Item: withSyncFields(item, 'plant', version, now) } },
  ]);
  return item as PlantItem;
}

export async function getPlant(userId: string, plantId: string): Promise<PlantItem | null> {
  const result = await dynamoDb.send(
    new GetCommand({ TableName: MAIN_TABLE, Key: keys.plant(userId, plantId) }),
  );
  return (result.Item as PlantItem) || null;
}

export async function listPlants(userId: string, statusFilter?: string): Promise<PlantItem[]> {
  const exprValues: Record<string, unknown> = {
    ':pk': `USER#${userId}`,
    ':sk': 'PLANT#',
  };
  let filterExpr: string | undefined;

  if (statusFilter) {
    filterExpr = '#status = :statusVal';
    exprValues[':statusVal'] = statusFilter;
  }

  const filters = ['attribute_not_exists(#deleted)'];
  const names: Record<string, string> = { '#deleted': 'deleted' };
  if (filterExpr) {
    filters.push(filterExpr);
    names['#status'] = 'status';
  }

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: MAIN_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: exprValues,
      FilterExpression: filters.join(' AND '),
      ExpressionAttributeNames: names,
    }),
  );
  return (result.Items || []) as PlantItem[];
}

export async function updatePlant(
  userId: string,
  plantId: string,
  updates: Partial<Pick<PlantItem, 'nickname' | 'notes' | 'areaId' | 'speciesId'>>,
): Promise<PlantItem | null> {
  const existing = await getPlant(userId, plantId);
  if (!existing) return null;

  const expressions: string[] = ['#updatedAt = :updatedAt'];
  const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
  const values: Record<string, unknown> = { ':updatedAt': new Date().toISOString() };

  const allowedFields = ['nickname', 'notes', 'areaId', 'speciesId'];
  for (const field of allowedFields) {
    if ((updates as Record<string, unknown>)[field] !== undefined) {
      expressions.push(`#${field} = :${field}`);
      names[`#${field}`] = field;
      values[`:${field}`] = (updates as Record<string, unknown>)[field];
    }
  }

  const now = values[':updatedAt'] as string;
  await commitVersionedWrite(userId, (version) => [
    {
      Update: {
        TableName: MAIN_TABLE,
        Key: keys.plant(userId, plantId),
        ...withSyncAttrs(
          {
            UpdateExpression: `SET ${expressions.join(', ')}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
          'plant',
          version,
          now,
        ),
      },
    },
  ]);

  return getPlant(userId, plantId);
}

export async function markPlantPlanted(userId: string, plantId: string): Promise<PlantItem | null> {
  const existing = await getPlant(userId, plantId);
  if (!existing) return null;
  if (existing.status === 'planted') return existing;
  if (existing.status === 'removed') return null;

  const now = new Date().toISOString();
  await commitVersionedWrite(userId, (version) => [
    {
      Update: {
        TableName: MAIN_TABLE,
        Key: keys.plant(userId, plantId),
        ...withSyncAttrs(
          {
            UpdateExpression: 'SET #status = :status, plantedAt = :now, #updatedAt = :now',
            ExpressionAttributeNames: { '#status': 'status', '#updatedAt': 'updatedAt' },
            ExpressionAttributeValues: { ':status': 'planted', ':now': now },
          },
          'plant',
          version,
          now,
        ),
      },
    },
  ]);

  return getPlant(userId, plantId);
}

// ──────────────────────────── Quota ────────────────────────────

export async function checkAndIncrementQuota(
  userId: string,
  resource: string,
  dailyLimit: number,
): Promise<{ allowed: boolean; used: number; limit: number }> {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = keys.quota(userId, resource, day);

  try {
    const result = await dynamoDb.send(
      new UpdateCommand({
        TableName: MAIN_TABLE,
        Key: key,
        UpdateExpression: 'SET #used = if_not_exists(#used, :zero) + :one, #limit = :limit, #resource = :resource, #day = :day',
        ConditionExpression: 'attribute_not_exists(#used) OR #used < :limit',
        ExpressionAttributeNames: {
          '#used': 'used',
          '#limit': 'limit',
          '#resource': 'resource',
          '#day': 'day',
        },
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':limit': dailyLimit,
          ':resource': resource,
          ':day': day,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    const attrs = result.Attributes || {};
    return { allowed: true, used: attrs.used as number, limit: dailyLimit };
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      // Quota exceeded — read current usage
      const existing = await dynamoDb.send(new GetCommand({ TableName: MAIN_TABLE, Key: key }));
      const used = (existing.Item?.used as number) || dailyLimit;
      return { allowed: false, used, limit: dailyLimit };
    }
    throw err;
  }
}

// ──────────────────────────── AI Pending ────────────────────────────

export interface AiPendingResult {
  plantId: string;
  createdAt: string;
  expiresAt: number; // Unix epoch for DynamoDB TTL
  result: {
    recognitionStatus: string;
    species?: Array<{ name: string; confidencePct: number }>;
    condition?: {
      status: string;
      summary: string;
      urgencyLevel?: string;
    };
    actions?: Array<{ code: string; label: string }>;
  };
}

export async function writePendingAiResult(
  userId: string,
  plantId: string,
  aiResult: AiPendingResult['result'],
): Promise<AiPendingResult> {
  const now = new Date();
  const expiresAt = Math.floor(now.getTime() / 1000) + 30 * 60; // 30 min TTL

  const item = {
    ...keys.pendingAi(userId, plantId),
    plantId,
    createdAt: now.toISOString(),
    expiresAt,
    result: aiResult,
  };

  await dynamoDb.send(new PutCommand({ TableName: AI_PENDING_TABLE, Item: item }));
  return item as AiPendingResult;
}

export async function getPendingAiResult(
  userId: string,
  plantId: string,
): Promise<AiPendingResult | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: AI_PENDING_TABLE,
      Key: keys.pendingAi(userId, plantId),
    }),
  );

  if (!result.Item) return null;

  // Check if expired (TTL is eventually consistent, so check manually too)
  const item = result.Item as AiPendingResult & { expiresAt: number };
  if (item.expiresAt < Math.floor(Date.now() / 1000)) {
    return null;
  }

  return item;
}

export async function deletePendingAiResult(userId: string, plantId: string): Promise<void> {
  await dynamoDb.send(
    new DeleteCommand({
      TableName: AI_PENDING_TABLE,
      Key: keys.pendingAi(userId, plantId),
    }),
  );
}

export async function applyAiResultToPlant(
  userId: string,
  plantId: string,
  aiResult: AiPendingResult['result'],
): Promise<PlantItem | null> {
  const now = new Date().toISOString();

  const stateAi: PlantState['ai'] = {
    updatedAt: now,
    recognitionStatus: aiResult.recognitionStatus,
    species: aiResult.species,
    actions: aiResult.actions,
  };

  const expressions: string[] = [
    '#state.ai = :ai',
    '#updatedAt = :now',
  ];
  const names: Record<string, string> = {
    '#state': 'state',
    '#updatedAt': 'updatedAt',
  };
  const values: Record<string, unknown> = {
    ':ai': stateAi,
    ':now': now,
  };

  if (aiResult.condition) {
    expressions.push('#state.#condition = :condition');
    expressions.push('#state.since = :since');
    expressions.push('#state.summary = :summary');
    names['#condition'] = 'condition';
    values[':condition'] = aiResult.condition.status;
    values[':since'] = now;
    values[':summary'] = aiResult.condition.summary;
  }

  // Ensure the state map exists first
  try {
    await dynamoDb.send(
      new UpdateCommand({
        TableName: MAIN_TABLE,
        Key: keys.plant(userId, plantId),
        UpdateExpression: 'SET #state = if_not_exists(#state, :empty)',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':empty': {} },
      }),
    );
  } catch {
    // Ignore — state may already exist
  }

  // The analysis is server-owned state, but it is still a change to the plant:
  // version it so synced devices receive it as `serverState`.
  await commitVersionedWrite(userId, (version) => [
    {
      Update: {
        TableName: MAIN_TABLE,
        Key: keys.plant(userId, plantId),
        ...withSyncAttrs(
          {
            UpdateExpression: `SET ${expressions.join(', ')}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
          'plant',
          version,
          now,
        ),
      },
    },
  ]);

  return getPlant(userId, plantId);
}

// ──────────────────────────── Catalog (Species) ────────────────────────────

export interface CatalogSpeciesItem {
  speciesId: string;
  commonName: string;
  scientificName: string;
  shortDescription?: string;
  soilType?: string;
  phMin?: number;
  phMax?: number;
  lightPreference?: string;
  waterNeeds?: string;
  growthRate?: string;
  matureSize?: string;
  tags?: string[];
}

export async function getSpecies(speciesId: string): Promise<CatalogSpeciesItem | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: MAIN_TABLE,
      Key: keys.catalogSpecies(speciesId),
    }),
  );
  return (result.Item as CatalogSpeciesItem) || null;
}

export async function listSpecies(search?: string, limit = 20, cursor?: string): Promise<{
  items: CatalogSpeciesItem[];
  nextCursor?: string;
}> {
  const exprValues: Record<string, unknown> = {
    ':pk': 'CATALOG#SPECIES',
    ':sk': 'SPECIES#',
  };

  let startKey: Record<string, unknown> | undefined;
  if (cursor) {
    startKey = { PK: 'CATALOG#SPECIES', SK: `SPECIES#${cursor}` };
  }

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: MAIN_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: exprValues,
      Limit: limit + 1,
      ExclusiveStartKey: startKey,
    }),
  );

  let items = (result.Items || []) as CatalogSpeciesItem[];

  // Client-side text filter (fine for small catalog)
  if (search) {
    const q = search.toLowerCase();
    items = items.filter(
      (s) =>
        s.commonName.toLowerCase().includes(q) ||
        s.scientificName.toLowerCase().includes(q),
    );
  }

  const hasMore = items.length > limit;
  const page = hasMore ? items.slice(0, limit) : items;
  const nextCursor = hasMore ? page[page.length - 1].speciesId : undefined;

  return { items: page, nextCursor };
}

export async function seedSpeciesToDynamo(speciesData: Array<Record<string, unknown>>): Promise<void> {
  for (const data of speciesData) {
    const speciesId = uuidv4();
    const item = {
      ...keys.catalogSpecies(speciesId),
      speciesId,
      ...data,
    };
    await dynamoDb.send(new PutCommand({ TableName: MAIN_TABLE, Item: item }));
  }
}
