/**
 * Optional per-user Cognito authentication.
 *
 * organizer is app-scoped: appAuthMiddleware (X-App-Key / Authorization: AppKey)
 * remains the required gate. This middleware layers user identity on top —
 * when a request also carries a Cognito access token
 * (`Authorization: Bearer <jwt>`), the token is verified and req.userId /
 * req.tokenClaims are populated so downstream handlers and requireEntitlement
 * can act per-user. Requests without a Bearer token pass through unchanged
 * (still app-scoped), so existing anonymous app clients keep working.
 *
 * A Bearer token that is present but invalid/expired is rejected (401) — we
 * don't silently downgrade a supplied identity.
 */
import { Request, Response, NextFunction } from 'express';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { ApiError, asyncHandler } from '../errors';
import { logger } from '../config/logger';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Cognito `sub` — present only for user-scoped (Bearer) requests. */
      userId?: string;
      userEmail?: string;
      /** Raw access-token claims, used by requireEntitlement. */
      tokenClaims?: Record<string, unknown>;
      /** Products the user is entitled to, parsed from the access token. */
      entitlements?: string[];
    }
  }
}

let verifier: ReturnType<typeof CognitoJwtVerifier.create> | null = null;

function getVerifier() {
  if (!verifier) {
    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    const clientId = process.env.COGNITO_CLIENT_ID;

    if (!userPoolId || !clientId) {
      throw new Error('COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID must be set');
    }

    verifier = CognitoJwtVerifier.create({
      userPoolId,
      tokenUse: 'access',
      clientId,
    });
  }
  return verifier;
}

export const optionalCognitoAuth = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;

    // Only a Bearer token carries a user identity. AppKey / missing headers are
    // handled by appAuthMiddleware — stay app-scoped here.
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      next();
      return;
    }

    const token = authHeader.slice(7);
    try {
      const payload = await getVerifier().verify(token);
      req.userId = payload.sub;
      req.userEmail = (payload as Record<string, unknown>).email as string | undefined;
      req.tokenClaims = payload as unknown as Record<string, unknown>;
    } catch (err) {
      logger.warn('JWT verification failed', { error: (err as Error).message });
      throw ApiError.unauthorized('Invalid or expired token');
    }
    next();
  },
);

/** Reset the verifier — used in tests to allow re-initialization. */
export function resetVerifier(): void {
  verifier = null;
}
