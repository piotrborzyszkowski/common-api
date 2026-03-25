import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createFamily, getFamilyByOwner } from '../services/familyService';

interface CreateFamilyBody {
  name?: string;
  firstKid: {
    name: string;
    avatarKey: string;
  };
}

export async function familyRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/families',
    async (
      request: FastifyRequest<{ Body: CreateFamilyBody }>,
      reply: FastifyReply
    ) => {
      const { name, firstKid } = request.body;

      if (!firstKid || !firstKid.name || !firstKid.avatarKey) {
        return reply.code(400).send({ error: 'firstKid with name and avatarKey is required' });
      }

      // Check if user already has a family
      const existing = await getFamilyByOwner(request.userId);
      if (existing) {
        return reply.code(409).send({ error: 'User already has a family' });
      }

      const result = await createFamily(request.userId, { name, firstKid });
      return reply.code(201).send(result);
    }
  );

  fastify.get('/families/self', async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await getFamilyByOwner(request.userId);

    if (!result) {
      return reply.code(404).send({ error: 'Family not found' });
    }

    return result;
  });
}
