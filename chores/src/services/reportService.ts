import { queryItems } from '../db/dynamodb';
import { loadConfig } from '../config';
import type { ChoreInstance, DaySummary } from '../models/types';

export async function getDaySummaries(
  familyId: string,
  kidId: string,
  from: string,
  limit: number
): Promise<DaySummary[]> {
  const config = loadConfig();

  // Query all instances for this kid in the date range using KidDateIndex
  const startDate = from;
  const endDate = new Date(new Date(from + 'T00:00:00Z').getTime() + limit * 86400000)
    .toISOString()
    .split('T')[0];

  const instances = await queryItems<ChoreInstance>(
    config.dynamodb.tableChoreInstances,
    'kidId = :kidId AND #d BETWEEN :startDate AND :endDate',
    {
      ':kidId': kidId,
      ':startDate': startDate,
      ':endDate': endDate,
    },
    {
      indexName: 'KidDateIndex',
      expressionAttributeNames: { '#d': 'date' },
      filterExpression: 'familyId = :familyId',
      expressionAttributeValues: { ':familyId': familyId },
    }
  );

  // Group by date
  const byDate = new Map<string, ChoreInstance[]>();
  for (const inst of instances) {
    const existing = byDate.get(inst.date) || [];
    existing.push(inst);
    byDate.set(inst.date, existing);
  }

  // Generate summaries for the date range
  const summaries: DaySummary[] = [];
  const d = new Date(from + 'T00:00:00Z');
  for (let i = 0; i < limit; i++) {
    const dateStr = d.toISOString().split('T')[0];
    const dayInstances = byDate.get(dateStr) || [];
    const total = dayInstances.length;
    const completed = dayInstances.filter((inst) => inst.status === 'done').length;
    const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;

    summaries.push({ date: dateStr, total, completed, percentage });
    d.setUTCDate(d.getUTCDate() + 1);
  }

  return summaries;
}
