import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { listChores, createChore, updateChore, deleteChore } from '../services/choreService';
import { getFamilyByOwner } from '../services/familyService';
import type { ChoreSchedule } from '../models/types';

interface CreateChoreBody {
  name: string;
  description?: string;
  assignedKidIds: string[];
  isMultiAssignee: boolean;
  schedule: ChoreSchedule;
}

interface UpdateChoreBody {
  name?: string;
  description?: string;
  assignedKidIds?: string[];
  isMultiAssignee?: boolean;
  schedule?: ChoreSchedule;
}

interface ChoreParams {
  choreId: string;
}

interface ChoreQuery {
  active?: string;
}

async function resolveFamilyId(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const family = await getFamilyByOwner(request.userId);
  if (!family) {
    reply.code(404).send({ error: 'Family not found. Create a family first.' });
    return null;
  }
  return family.id;
}

export async function choreRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/chores',
    async (request: FastifyRequest<{ Querystring: ChoreQuery }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { active } = request.query;
      let activeFilter: boolean | undefined;
      if (active === 'true') activeFilter = true;
      else if (active === 'false') activeFilter = false;

      const chores = await listChores(familyId, activeFilter);
      return chores;
    }
  );

  fastify.post(
    '/chores',
    async (request: FastifyRequest<{ Body: CreateChoreBody }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { name, description, assignedKidIds, isMultiAssignee, schedule } = request.body;

      if (!name || !assignedKidIds || assignedKidIds.length === 0 || !schedule) {
        return reply.code(400).send({
          error: 'name, assignedKidIds (non-empty), and schedule are required',
        });
      }

      const chore = await createChore(familyId, {
        name,
        description,
        assignedKidIds,
        isMultiAssignee: isMultiAssignee ?? false,
        schedule,
      });
      return reply.code(201).send(chore);
    }
  );

  fastify.put(
    '/chores/:choreId',
    async (
      request: FastifyRequest<{ Params: ChoreParams; Body: UpdateChoreBody }>,
      reply: FastifyReply
    ) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { choreId } = request.params;
      const data = request.body;

      await updateChore(familyId, choreId, data);
      return reply.code(200).send({ success: true });
    }
  );

  fastify.delete(
    '/chores/:choreId',
    async (request: FastifyRequest<{ Params: ChoreParams }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { choreId } = request.params;

      await deleteChore(familyId, choreId);
      return reply.code(204).send();
    }
  );
}
