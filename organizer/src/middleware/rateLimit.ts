/**
 * Lightweight per-app-key sliding-window rate limiter.
 *
 * In-memory only — sufficient for a single small Fargate task and a first-pass
 * abuse control. If the service scales horizontally this should move to a
 * shared store (e.g. DynamoDB with TTL or Redis); the hook shape stays the same.
 */
import { Request, Response, NextFunction } from 'express';
import { loadConfig } from '../config';
import { ApiError } from '../errors';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function rateLimitMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const { rateLimitWindowMs, rateLimitMax } = loadConfig().auth;

  // Prefer the authenticated key fingerprint; fall back to client IP.
  const id = req.appKeyFingerprint || req.ip || 'anonymous';
  const now = Date.now();

  let bucket = buckets.get(id);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + rateLimitWindowMs };
    buckets.set(id, bucket);
  }

  bucket.count += 1;
  if (bucket.count > rateLimitMax) {
    throw ApiError.tooManyRequests(
      `Rate limit of ${rateLimitMax} requests per ${Math.round(rateLimitWindowMs / 1000)}s exceeded`,
    );
  }

  next();
}

/** Test helper — clears all rate-limit state. */
export function resetRateLimit(): void {
  buckets.clear();
}
