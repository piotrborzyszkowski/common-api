import { v4 as uuidv4 } from 'uuid';
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { dynamoDb, MAIN_TABLE, AI_PENDING_TABLE } from '../config/dynamodb';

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

  await dynamoDb.send(new PutCommand({ TableName: MAIN_TABLE, Item: item }));
  return item as AreaItem;
}

export async function getArea(userId: string, areaId: string): Promise<AreaItem | null> {
  const result = await dynamoDb.send(
    new GetCommand({ TableName: MAIN_TABLE, Key: keys.area(userId, areaId) }),
  );
  return (result.Item as AreaItem) || null;
}

export async function listAreas(userId: string, includeArchived = false): Promise<AreaItem[]> {
  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: MAIN_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'AREA#',
        ...(includeArchived ? {} : { ':archived': false }),
      },
      ...(includeArchived
        ? {}
        : { FilterExpression: 'isArchived = :archived' }),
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

  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.area(userId, areaId),
      UpdateExpression: `SET ${expressions.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );
  return result.Attributes as AreaItem;
}

export async function archiveArea(userId: string, areaId: string): Promise<AreaItem | null> {
  const existing = await getArea(userId, areaId);
  if (!existing) return null;

  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.area(userId, areaId),
      UpdateExpression: 'SET isArchived = :val, #updatedAt = :now',
      ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
      ExpressionAttributeValues: { ':val': true, ':now': new Date().toISOString() },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return result.Attributes as AreaItem;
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

  await dynamoDb.send(new PutCommand({ TableName: MAIN_TABLE, Item: item }));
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

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: MAIN_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: exprValues,
      ...(filterExpr
        ? {
            FilterExpression: filterExpr,
            ExpressionAttributeNames: { '#status': 'status' },
          }
        : {}),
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

  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.plant(userId, plantId),
      UpdateExpression: `SET ${expressions.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );
  return result.Attributes as PlantItem;
}

export async function markPlantPlanted(userId: string, plantId: string): Promise<PlantItem | null> {
  const existing = await getPlant(userId, plantId);
  if (!existing) return null;
  if (existing.status === 'planted') return existing;
  if (existing.status === 'removed') return null;

  const now = new Date().toISOString();
  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.plant(userId, plantId),
      UpdateExpression: 'SET #status = :status, plantedAt = :now, #updatedAt = :now',
      ExpressionAttributeNames: { '#status': 'status', '#updatedAt': 'updatedAt' },
      ExpressionAttributeValues: { ':status': 'planted', ':now': now },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return result.Attributes as PlantItem;
}

// ──────────────────────────── Quota ────────────────────────────

/**
 * Reserves `amount` units of a per-user, per-day allowance, atomically.
 *
 * `amount` exists because not every allowance counts calls: /v2/ai/transcribe is
 * metered in seconds of audio, so one request can consume 12 units. The
 * conditional update is what makes that safe under concurrency — the check and
 * the increment are one operation, so two simultaneous requests cannot both pass
 * a limit that only one of them fits under.
 *
 * The condition compares against `dailyLimit - amount` rather than the limit,
 * because DynamoDB cannot do arithmetic in a ConditionExpression. For the default
 * amount of 1 that is exactly the old `used < limit`.
 */
export async function checkAndIncrementQuota(
  userId: string,
  resource: string,
  dailyLimit: number,
  amount = 1,
): Promise<{ allowed: boolean; used: number; limit: number }> {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = keys.quota(userId, resource, day);
  const headroom = dailyLimit - amount;

  // A single request larger than the whole allowance can never be admitted; skip
  // the write rather than sending a condition that cannot hold.
  if (headroom < 0) {
    const existing = await dynamoDb.send(new GetCommand({ TableName: MAIN_TABLE, Key: key }));
    return { allowed: false, used: (existing.Item?.used as number) || 0, limit: dailyLimit };
  }

  try {
    const result = await dynamoDb.send(
      new UpdateCommand({
        TableName: MAIN_TABLE,
        Key: key,
        UpdateExpression: 'SET #used = if_not_exists(#used, :zero) + :amount, #limit = :limit, #resource = :resource, #day = :day',
        ConditionExpression: 'attribute_not_exists(#used) OR #used <= :headroom',
        ExpressionAttributeNames: {
          '#used': 'used',
          '#limit': 'limit',
          '#resource': 'resource',
          '#day': 'day',
        },
        ExpressionAttributeValues: {
          ':zero': 0,
          ':amount': amount,
          ':headroom': headroom,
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

/**
 * Hands back units reserved by checkAndIncrementQuota when the work they paid for
 * never happened (an upstream failure, not a refusal).
 *
 * Only used by the seconds-metered transcription allowance, where a failed call
 * would otherwise silently eat minutes of a user's day. Best-effort by design:
 * the caller has already failed the request, and a failed refund must not turn a
 * 502 into a 500. The condition keeps `used` from going negative if the day
 * rolled over between the charge and the refund.
 */
export async function releaseQuota(
  userId: string,
  resource: string,
  amount: number,
): Promise<void> {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.quota(userId, resource, day),
      UpdateExpression: 'SET #used = #used - :amount',
      ConditionExpression: 'attribute_exists(#used) AND #used >= :amount',
      ExpressionAttributeNames: { '#used': 'used' },
      ExpressionAttributeValues: { ':amount': amount },
    }),
  );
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

  const result = await dynamoDb.send(
    new UpdateCommand({
      TableName: MAIN_TABLE,
      Key: keys.plant(userId, plantId),
      UpdateExpression: `SET ${expressions.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );

  return result.Attributes as PlantItem;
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
