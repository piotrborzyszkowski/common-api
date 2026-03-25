import { FastifyInstance } from 'fastify';
import type { ChoreTemplate } from '../models/types';

const CHORE_TEMPLATES: ChoreTemplate[] = [
  { name: 'Make bed', category: 'morning', defaultTime: '07:30', defaultFrequency: 'daily' },
  { name: 'Brush teeth', category: 'morning', defaultTime: '07:00', defaultFrequency: 'daily' },
  { name: 'Get dressed', category: 'morning', defaultTime: '07:15', defaultFrequency: 'daily' },
  { name: 'Empty dishwasher', category: 'afternoon', defaultTime: '15:00', defaultFrequency: 'daily' },
  { name: 'Tidy room', category: 'afternoon', defaultTime: '16:00', defaultFrequency: 'daily' },
  { name: 'Pack school bag', category: 'evening', defaultTime: '19:00', defaultFrequency: 'weekdays' },
  { name: 'Put toys away', category: 'evening', defaultTime: '18:30', defaultFrequency: 'daily' },
  { name: 'Clean room', category: 'weekly', defaultTime: '10:00', defaultFrequency: 'weekends' },
];

export async function templateRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/chore-templates', async (_request, _reply) => {
    return CHORE_TEMPLATES;
  });
}
