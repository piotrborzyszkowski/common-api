import { randomUUID } from 'crypto';
import { putItem, queryItems, deleteItem, updateItem, batchDeleteItems } from '../db/dynamodb';
import { loadConfig } from '../config';
import type { Kid, Chore, ChoreInstance } from '../models/types';
import { deleteChore } from './choreService';

export async function listKids(familyId: string): Promise<Kid[]> {
  const config = loadConfig();
  return queryItems<Kid>(
    config.dynamodb.tableKids,
    'familyId = :familyId',
    { ':familyId': familyId }
  );
}

export async function createKid(
  familyId: string,
  data: { name: string; avatarKey: string }
): Promise<Kid> {
  const config = loadConfig();
  const now = new Date().toISOString();
  const kidId = randomUUID();

  const kid: Kid = {
    id: kidId,
    familyId,
    name: data.name,
    avatarKey: data.avatarKey,
    createdAt: now,
    isActive: true,
  };

  await putItem(config.dynamodb.tableKids, kid);
  return kid;
}

export async function updateKid(
  familyId: string,
  kidId: string,
  data: { name?: string; avatarKey?: string; isActive?: boolean }
): Promise<void> {
  const config = loadConfig();

  const expressions: string[] = [];
  const values: Record<string, unknown> = {};
  const names: Record<string, string> = {};

  if (data.name !== undefined) {
    expressions.push('#n = :name');
    values[':name'] = data.name;
    names['#n'] = 'name';
  }
  if (data.avatarKey !== undefined) {
    expressions.push('avatarKey = :avatarKey');
    values[':avatarKey'] = data.avatarKey;
  }
  if (data.isActive !== undefined) {
    expressions.push('isActive = :isActive');
    values[':isActive'] = data.isActive;
  }

  if (expressions.length === 0) return;

  await updateItem(
    config.dynamodb.tableKids,
    { familyId, id: kidId },
    `SET ${expressions.join(', ')}`,
    values,
    Object.keys(names).length > 0 ? names : undefined
  );
}

export async function deleteKid(familyId: string, kidId: string): Promise<void> {
  const config = loadConfig();

  // 1. Delete the kid record
  await deleteItem(config.dynamodb.tableKids, { familyId, id: kidId });

  // 2. Clean up chore assignments
  const chores = await queryItems<Chore>(
    config.dynamodb.tableChores,
    'familyId = :familyId',
    { ':familyId': familyId }
  );

  for (const chore of chores) {
    if (chore.assignedKidIds.includes(kidId)) {
      const updatedKidIds = chore.assignedKidIds.filter((id) => id !== kidId);
      if (updatedKidIds.length === 0) {
        await deleteChore(familyId, chore.id);
      } else {
        await updateItem(
          config.dynamodb.tableChores,
          { familyId, id: chore.id },
          'SET assignedKidIds = :kidIds',
          { ':kidIds': updatedKidIds }
        );
      }
    }
  }

  // 3. Delete all instances for this kid (using KidDateIndex GSI)
  const instances = await queryItems<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    'kidId = :kidId',
    { ':kidId': kidId },
    { indexName: 'KidDateIndex' }
  );

  if (instances.length > 0) {
    await batchDeleteItems(
      config.dynamodb.tableChoreInstances,
      instances.map((i) => ({ familyId: i.familyId, id: i.id }))
    );
  }
}
