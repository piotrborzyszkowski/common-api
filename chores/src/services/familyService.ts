import { randomUUID } from 'crypto';
import { putItem, getItem, queryItems } from '../db/dynamodb';
import { loadConfig } from '../config';
import type { Family, Kid } from '../models/types';

export async function createFamily(
  ownerId: string,
  data: { name?: string; firstKid: { name: string; avatarKey: string } }
): Promise<{ familyId: string; kidId: string }> {
  const config = loadConfig();
  const now = new Date().toISOString();
  const familyId = randomUUID();
  const kidId = randomUUID();

  const family: Family = {
    id: familyId,
    name: data.name,
    createdAt: now,
    ownerId,
  };

  const kid: Kid = {
    id: kidId,
    familyId,
    name: data.firstKid.name,
    avatarKey: data.firstKid.avatarKey,
    createdAt: now,
    isActive: true,
  };

  await putItem(config.dynamodb.tableFamilies, family);
  await putItem(config.dynamodb.tableKids, kid);

  return { familyId, kidId };
}

export async function getFamilyByOwner(
  ownerId: string
): Promise<Family | null> {
  const config = loadConfig();

  // Look up family by ownerId using GSI
  const families = await queryItems<Family>(
    config.dynamodb.tableFamilies,
    'ownerId = :ownerId',
    { ':ownerId': ownerId },
    { indexName: 'OwnerIndex' }
  );

  if (families.length === 0) {
    return null;
  }

  return families[0];
}
