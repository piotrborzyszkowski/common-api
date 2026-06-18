/**
 * App-level authentication middleware.
 *
 * Rejects requests that don't present a valid app key. The key may be sent as:
 *   - `X-App-Key: <key>` header (preferred), or
 *   - `Authorization: AppKey <key>`
 *
 * This is intentionally app-scoped, NOT per-user: it gates anonymous abuse of
 * the rating endpoint. A key shipped inside a mobile app must be treated as
 * extractable — it is a low-trust gate, not a high-trust authN control.
 */
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { ApiError, asyncHandler } from '../errors';
import { isValidKey } from '../services/appKeyStore';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Short, non-reversible fingerprint of the presented app key (for logs). */
      appKeyFingerprint?: string;
    }
  }
}

function extractKey(req: Request): string | undefined {
  const headerKey = req.headers['x-app-key'];
  if (typeof headerKey === 'string' && headerKey.length > 0) {
    return headerKey;
  }
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('AppKey ')) {
    return auth.slice('AppKey '.length).trim();
  }
  return undefined;
}

function fingerprint(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export const appAuthMiddleware = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const key = extractKey(req);
    if (!(await isValidKey(key))) {
      throw ApiError.unauthorized('Missing or invalid app key');
    }
    // key is defined here because isValidKey returned true
    req.appKeyFingerprint = fingerprint(key as string);
    next();
  },
);
