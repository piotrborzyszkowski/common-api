/**
 * Optional two-layer sliding-window rate limiter (per IP + per device).
 *
 * Disabled by default (BREAD_RATE_LIMIT_ENABLED). When enabled it mirrors the
 * organizer service: a per-IP backstop plus a per-device limit keyed on the
 * required X-Device-Id header. In-memory fixed windows — fine for a single
 * Fargate task; move to a shared store (Redis / DynamoDB+TTL) before scaling
 * horizontally.
 */
import { Request, Response, NextFunction } from 'express';
import { loadConfig } from '../config';
import { ApiError } from '../errors';

interface Bucket {
  count: number;
  resetAt: number;
}

const deviceBuckets = new Map<string, Bucket>();
const ipBuckets = new Map<string, Bucket>();

function checkBucket(
  map: Map<string, Bucket>,
  key: string,
  windowMs: number,
  max: number,
  errorMsg: string,
): void {
  const now = Date.now();
  let bucket = map.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    map.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) {
    throw ApiError.tooManyRequests(errorMsg);
  }
}

export function rateLimitMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const {
    rateLimitEnabled,
    rateLimitDeviceWindowMs,
    rateLimitDeviceMax,
    rateLimitIpWindowMs,
    rateLimitIpMax,
  } = loadConfig().auth;

  if (!rateLimitEnabled) {
    next();
    return;
  }

  const deviceId = req.headers['x-device-id'];
  if (typeof deviceId !== 'string' || deviceId.length === 0) {
    throw ApiError.badRequest('X-Device-Id header is required');
  }

  const ip = req.ip || 'unknown';
  checkBucket(
    ipBuckets,
    ip,
    rateLimitIpWindowMs,
    rateLimitIpMax,
    `Rate limit of ${rateLimitIpMax} requests per ${Math.round(rateLimitIpWindowMs / 1000)}s per IP exceeded`,
  );

  checkBucket(
    deviceBuckets,
    deviceId,
    rateLimitDeviceWindowMs,
    rateLimitDeviceMax,
    `Rate limit of ${rateLimitDeviceMax} requests per ${Math.round(rateLimitDeviceWindowMs / 1000)}s per device exceeded`,
  );

  next();
}

/** Test helper — clears all rate-limit state. */
export function resetRateLimit(): void {
  deviceBuckets.clear();
  ipBuckets.clear();
}
