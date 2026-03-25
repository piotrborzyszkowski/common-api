import { randomUUID } from 'crypto';
import { putItem, queryItems, deleteItem, updateItem, batchDeleteItems } from '../db/dynamodb';
import { loadConfig } from '../config';
import type { Chore, ChoreSchedule, ChoreInstance } from '../models/types';

export async function listChores(
  familyId: string,
  activeFilter?: boolean
): Promise<Chore[]> {
  const config = loadConfig();

  const items = await queryItems<Chore>(
    config.dynamodb.tableChores,
    'familyId = :familyId',
    { ':familyId': familyId },
    activeFilter !== undefined
      ? {
          filterExpression: 'schedule.isActive = :isActive',
          expressionAttributeValues: { ':isActive': activeFilter },
        }
      : undefined
  );

  return items;
}

export async function createChore(
  familyId: string,
  data: {
    name: string;
    description?: string;
    assignedKidIds: string[];
    isMultiAssignee: boolean;
    schedule: ChoreSchedule;
  }
): Promise<Chore> {
  const config = loadConfig();
  const now = new Date().toISOString();
  const choreId = randomUUID();

  const chore: Chore = {
    id: choreId,
    familyId,
    name: data.name,
    description: data.description,
    assignedKidIds: data.assignedKidIds,
    isMultiAssignee: data.isMultiAssignee,
    schedule: data.schedule,
    createdAt: now,
  };

  await putItem(config.dynamodb.tableChores, chore);
  return chore;
}

export async function updateChore(
  familyId: string,
  choreId: string,
  data: {
    name?: string;
    description?: string;
    assignedKidIds?: string[];
    isMultiAssignee?: boolean;
    schedule?: ChoreSchedule;
  }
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
  if (data.description !== undefined) {
    expressions.push('description = :description');
    values[':description'] = data.description;
  }
  if (data.assignedKidIds !== undefined) {
    expressions.push('assignedKidIds = :assignedKidIds');
    values[':assignedKidIds'] = data.assignedKidIds;
  }
  if (data.isMultiAssignee !== undefined) {
    expressions.push('isMultiAssignee = :isMultiAssignee');
    values[':isMultiAssignee'] = data.isMultiAssignee;
  }
  if (data.schedule !== undefined) {
    expressions.push('schedule = :schedule');
    values[':schedule'] = data.schedule;
  }

  if (expressions.length === 0) return;

  await updateItem(
    config.dynamodb.tableChores,
    { familyId, id: choreId },
    `SET ${expressions.join(', ')}`,
    values,
    Object.keys(names).length > 0 ? names : undefined
  );
}

export async function deleteChore(familyId: string, choreId: string): Promise<void> {
  const config = loadConfig();

  // Delete the chore record
  await deleteItem(config.dynamodb.tableChores, { familyId, id: choreId });

  // Delete all instances for this chore (using ChoreDateIndex GSI)
  const instances = await queryItems<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    'choreId = :choreId',
    { ':choreId': choreId },
    { indexName: 'ChoreDateIndex' }
  );

  if (instances.length > 0) {
    await batchDeleteItems(
      config.dynamodb.tableChoreInstances,
      instances.map((i) => ({ familyId: i.familyId, id: i.id }))
    );
  }
}
