import { Request, Response, NextFunction } from 'express';
import { logger } from '../config/logger';

declare global {
  namespace Express {
    interface Request {
      /** Products the user is entitled to, parsed from the access token. */
      entitlements?: string[];
    }
  }
}

/**
 * Entitlements live in the common users service (users-api) and will be
 * mirrored into the access token as a custom:entitlements claim by a Cognito
 * pre-token-generation trigger (see docs/USERS_API.md). Until that store and
 * trigger exist, enforcement stays off: the middleware parses whatever claim
 * is present and lets everyone through unless ENFORCE_ENTITLEMENTS=true.
 */
const ENTITLEMENTS_CLAIM = 'custom:entitlements';

function parseEntitlements(claims: Record<string, unknown> | undefined): string[] {
  const raw = claims?.[ENTITLEMENTS_CLAIM];
  if (typeof raw !== 'string') return [];
  return raw.split(/[,\s]+/).filter(Boolean);
}

/**
 * Must run after cognitoAuthMiddleware (needs req.tokenClaims / req.userId).
 */
export function requireEntitlement(product: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const entitlements = parseEntitlements(req.tokenClaims);
    req.entitlements = entitlements;

    const entitled = entitlements.includes(product);

    if (process.env.ENFORCE_ENTITLEMENTS !== 'true') {
      if (!entitled) {
        logger.debug('entitlement missing (enforcement off, allowing)', {
          product,
          userId: req.userId,
        });
      }
      next();
      return;
    }

    if (!entitled) {
      logger.warn('entitlement denied', { product, userId: req.userId });
      res.status(403).json({ error: 'Not entitled to this product', required: product });
      return;
    }

    next();
  };
}
