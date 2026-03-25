import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getDaySummaries } from '../services/reportService';
import { getFamilyByOwner } from '../services/familyService';

interface ReportsQuery {
  kidId: string;
  from: string;
  limit?: string;
}

async function resolveFamilyId(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const family = await getFamilyByOwner(request.userId);
  if (!family) {
    reply.code(404).send({ error: 'Family not found. Create a family first.' });
    return null;
  }
  return family.id;
}

export async function reportRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/reports/days',
    async (request: FastifyRequest<{ Querystring: ReportsQuery }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { kidId, from, limit } = request.query;

      if (!kidId || !from) {
        return reply.code(400).send({ error: 'kidId and from query parameters are required' });
      }

      const limitNum = limit ? parseInt(limit, 10) : 14;

      if (isNaN(limitNum) || limitNum < 1 || limitNum > 90) {
        return reply.code(400).send({ error: 'limit must be between 1 and 90' });
      }

      const summaries = await getDaySummaries(familyId, kidId, from, limitNum);
      return summaries;
    }
  );
}
