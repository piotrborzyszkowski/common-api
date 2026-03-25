import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  getOrCreateInstances,
  categorizeInstances,
  completeInstance,
  multiComplete,
} from '../services/instanceService';
import { getFamilyByOwner } from '../services/familyService';

interface TodayQuery {
  kidId: string;
  date?: string;
}

interface InstanceParams {
  instanceId: string;
}

interface MultiCompleteBody {
  doneByKidId: string;
}

async function resolveFamilyId(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const family = await getFamilyByOwner(request.userId);
  if (!family) {
    reply.code(404).send({ error: 'Family not found. Create a family first.' });
    return null;
  }
  return family.id;
}

export async function todayRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/today',
    async (request: FastifyRequest<{ Querystring: TodayQuery }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { kidId, date } = request.query;

      if (!kidId) {
        return reply.code(400).send({ error: 'kidId query parameter is required' });
      }

      const targetDate = date || new Date().toISOString().split('T')[0];

      const instances = await getOrCreateInstances(familyId, kidId, targetDate);

      // Get current time in HH:MM format
      const now = new Date();
      const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

      const categorized = categorizeInstances(instances, currentTime);
      return categorized;
    }
  );

  fastify.post(
    '/instances/:instanceId/complete',
    async (request: FastifyRequest<{ Params: InstanceParams }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { instanceId } = request.params;

      try {
        const instance = await completeInstance(familyId, instanceId);
        return instance;
      } catch (err) {
        if (err instanceof Error && err.message === 'Instance not found') {
          return reply.code(404).send({ error: 'Instance not found' });
        }
        throw err;
      }
    }
  );

  fastify.post(
    '/instances/:instanceId/multi-complete',
    async (
      request: FastifyRequest<{ Params: InstanceParams; Body: MultiCompleteBody }>,
      reply: FastifyReply
    ) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { instanceId } = request.params;
      const { doneByKidId } = request.body;

      if (!doneByKidId) {
        return reply.code(400).send({ error: 'doneByKidId is required' });
      }

      try {
        const instance = await multiComplete(familyId, instanceId, doneByKidId);
        return instance;
      } catch (err) {
        if (err instanceof Error && err.message === 'Instance not found') {
          return reply.code(404).send({ error: 'Instance not found' });
        }
        throw err;
      }
    }
  );
}
