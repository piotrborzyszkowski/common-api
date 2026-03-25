import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { listKids, createKid, updateKid, deleteKid } from '../services/kidService';
import { getFamilyByOwner } from '../services/familyService';

interface CreateKidBody {
  name: string;
  avatarKey: string;
}

interface UpdateKidBody {
  name?: string;
  avatarKey?: string;
  isActive?: boolean;
}

interface KidParams {
  kidId: string;
}

async function resolveFamilyId(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const family = await getFamilyByOwner(request.userId);
  if (!family) {
    reply.code(404).send({ error: 'Family not found. Create a family first.' });
    return null;
  }
  return family.id;
}

export async function kidRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/kids', async (request: FastifyRequest, reply: FastifyReply) => {
    const familyId = await resolveFamilyId(request, reply);
    if (!familyId) return;

    const kids = await listKids(familyId);
    return kids;
  });

  fastify.post(
    '/kids',
    async (request: FastifyRequest<{ Body: CreateKidBody }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { name, avatarKey } = request.body;

      if (!name || !avatarKey) {
        return reply.code(400).send({ error: 'name and avatarKey are required' });
      }

      const kid = await createKid(familyId, { name, avatarKey });
      return reply.code(201).send(kid);
    }
  );

  fastify.put(
    '/kids/:kidId',
    async (
      request: FastifyRequest<{ Params: KidParams; Body: UpdateKidBody }>,
      reply: FastifyReply
    ) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { kidId } = request.params;
      const data = request.body;

      await updateKid(familyId, kidId, data);
      return reply.code(200).send({ success: true });
    }
  );

  fastify.delete(
    '/kids/:kidId',
    async (request: FastifyRequest<{ Params: KidParams }>, reply: FastifyReply) => {
      const familyId = await resolveFamilyId(request, reply);
      if (!familyId) return;

      const { kidId } = request.params;

      await deleteKid(familyId, kidId);
      return reply.code(204).send();
    }
  );
}
