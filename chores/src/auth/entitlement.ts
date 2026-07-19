import { FastifyRequest, FastifyReply } from 'fastify';

/**
 * Entitlements live in the common users service (users-api) and will be
 * mirrored into the access token as a custom:entitlements claim by a Cognito
 * pre-token-generation trigger (see docs/USERS_API.md). Until that store and
 * trigger exist, enforcement stays off: the hook parses whatever claim is
 * present and lets everyone through unless ENFORCE_ENTITLEMENTS=true.
 *
 * Mirrors plants/src/middleware/entitlement.ts, adapted to Fastify.
 */
const ENTITLEMENTS_CLAIM = 'custom:entitlements';

function parseEntitlements(claims: Record<string, unknown> | undefined): string[] {
  const raw = claims?.[ENTITLEMENTS_CLAIM];
  if (typeof raw !== 'string') return [];
  return raw.split(/[,\s]+/).filter(Boolean);
}

/**
 * Must run after cognitoAuthHook (needs request.tokenClaims / request.userId).
 * Returns a Fastify onRequest-style hook.
 */
export function requireEntitlement(product: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const entitlements = parseEntitlements(request.tokenClaims);
    request.entitlements = entitlements;

    const entitled = entitlements.includes(product);

    if (process.env.ENFORCE_ENTITLEMENTS !== 'true') {
      if (!entitled) {
        request.log.debug(
          { product, userId: request.userId },
          'entitlement missing (enforcement off, allowing)',
        );
      }
      return;
    }

    if (!entitled) {
      request.log.warn({ product, userId: request.userId }, 'entitlement denied');
      reply.code(403).send({ error: 'Not entitled to this product', required: product });
      return;
    }
  };
}
