/**
 * Optional app-level authentication.
 *
 * v1 ships "internal/private first": auth is DISABLED unless app keys are
 * configured (BREAD_APP_KEYS) or BREAD_AUTH_REQUIRED=true. When enabled, a
 * request must present a valid app key as:
 *   - `X-App-Key: <key>` header (preferred), or
 *   - `Authorization: AppKey <key>`
 *
 * This is app-scoped, NOT per-user — it gates anonymous abuse once the endpoint
 * is exposed publicly. The hook is wired now so locking the endpoint down later
 * is a config change, not a code change.
 */
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { loadConfig } from '../config';
import { ApiError } from '../errors';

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

export function appAuthMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const { enabled, envKeys } = loadConfig().auth;
  if (!enabled) {
    next();
    return;
  }

  const key = extractKey(req);
  if (!key || !envKeys.includes(key)) {
    throw ApiError.unauthorized('Missing or invalid app key');
  }
  req.appKeyFingerprint = fingerprint(key);
  next();
}
