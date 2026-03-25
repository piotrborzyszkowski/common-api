import { randomUUID } from 'crypto';
import { putItem, getItem, queryItems, updateItem } from '../db/dynamodb';
import { loadConfig } from '../config';
import { listChores } from './choreService';
import type { Chore, ChoreInstance, TodayResponse } from '../models/types';

function isChoreScheduledForDate(chore: Chore, date: string): boolean {
  const d = new Date(date + 'T00:00:00Z');
  const dayOfWeek = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat

  if (!chore.schedule.isActive) return false;
  if (date < chore.schedule.startDate) return false;

  switch (chore.schedule.frequency) {
    case 'daily':
      return true;
    case 'weekdays':
      return dayOfWeek >= 1 && dayOfWeek <= 5;
    case 'weekends':
      return dayOfWeek === 0 || dayOfWeek === 6;
    case 'custom':
      return (chore.schedule.customDays || []).includes(dayOfWeek);
    default:
      return false;
  }
}

export async function getOrCreateInstances(
  familyId: string,
  kidId: string,
  date: string
): Promise<ChoreInstance[]> {
  const config = loadConfig();

  // Get all active chores assigned to this kid
  const allChores = await listChores(familyId, true);
  const kidChores = allChores.filter((c) => c.assignedKidIds.includes(kidId));

  // Get existing instances for this kid+date using KidDateIndex GSI
  const existingInstances = await queryItems<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    'kidId = :kidId AND #d = :date',
    { ':kidId': kidId, ':date': date },
    {
      indexName: 'KidDateIndex',
      expressionAttributeNames: { '#d': 'date' },
    }
  );

  const existingByChoreAndTime = new Map<string, ChoreInstance>();
  for (const inst of existingInstances) {
    existingByChoreAndTime.set(`${inst.choreId}#${inst.scheduledTime}`, inst);
  }

  const instances: ChoreInstance[] = [];

  for (const chore of kidChores) {
    if (!isChoreScheduledForDate(chore, date)) continue;

    for (const time of chore.schedule.reminderTimes) {
      const key = `${chore.id}#${time}`;
      const existing = existingByChoreAndTime.get(key);

      if (existing) {
        instances.push(existing);
      } else {
        const instanceId = randomUUID();
        const instance: ChoreInstance = {
          id: instanceId,
          familyId,
          choreId: chore.id,
          kidId,
          date,
          scheduledTime: time,
          status: 'pending',
        };

        await putItem(config.dynamodb.tableChoreInstances, instance);
        instances.push(instance);
      }
    }
  }

  return instances;
}

export function categorizeInstances(
  instances: ChoreInstance[],
  currentTime: string
): TodayResponse {
  const overdue: ChoreInstance[] = [];
  const dueNow: ChoreInstance[] = [];
  const laterToday: ChoreInstance[] = [];

  const [currentHour, currentMinute] = currentTime.split(':').map(Number);
  const currentMinutes = currentHour * 60 + currentMinute;

  for (const instance of instances) {
    if (instance.status === 'done') {
      dueNow.push(instance);
      continue;
    }

    const [schedHour, schedMinute] = instance.scheduledTime.split(':').map(Number);
    const schedMinutes = schedHour * 60 + schedMinute;
    const diffMinutes = currentMinutes - schedMinutes;

    if (diffMinutes > 30) {
      overdue.push(instance);
    } else if (diffMinutes >= -30) {
      dueNow.push(instance);
    } else {
      laterToday.push(instance);
    }
  }

  const sortByTime = (a: ChoreInstance, b: ChoreInstance) =>
    a.scheduledTime.localeCompare(b.scheduledTime);

  overdue.sort(sortByTime);
  dueNow.sort(sortByTime);
  laterToday.sort(sortByTime);

  return { overdue, dueNow, laterToday };
}

export async function completeInstance(
  familyId: string,
  instanceId: string
): Promise<ChoreInstance> {
  const config = loadConfig();

  const instance = await getItem<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    { familyId, id: instanceId }
  );

  if (!instance) {
    throw Object.assign(new Error('Instance not found'), { statusCode: 404 });
  }

  const newStatus = instance.status === 'done' ? 'pending' : 'done';
  const completedAt = newStatus === 'done' ? new Date().toISOString() : null;

  await updateItem(
    config.dynamodb.tableChoreInstances,
    { familyId, id: instanceId },
    'SET #s = :status, completedAt = :completedAt',
    { ':status': newStatus, ':completedAt': completedAt },
    { '#s': 'status' }
  );

  return {
    ...instance,
    status: newStatus,
    completedAt: completedAt || undefined,
  };
}

export async function multiComplete(
  familyId: string,
  instanceId: string,
  doneByKidId: string
): Promise<ChoreInstance> {
  const config = loadConfig();

  const instance = await getItem<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    { familyId, id: instanceId }
  );

  if (!instance) {
    throw Object.assign(new Error('Instance not found'), { statusCode: 404 });
  }

  const completedAt = new Date().toISOString();

  await updateItem(
    config.dynamodb.tableChoreInstances,
    { familyId, id: instanceId },
    'SET #s = :status, doneByKidId = :doneByKidId, completedAt = :completedAt',
    {
      ':status': 'done',
      ':doneByKidId': doneByKidId,
      ':completedAt': completedAt,
    },
    { '#s': 'status' }
  );

  return {
    ...instance,
    status: 'done',
    doneByKidId,
    completedAt,
  };
}
