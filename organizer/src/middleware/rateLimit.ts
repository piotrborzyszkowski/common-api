/**
 * Two-layer sliding-window rate limiter.
 *
 * Layer 1 — per IP:     always enforced; backstop against distributed floods.
 * Layer 2 — per device: keyed on the required X-Device-Id header (UUID set by
 *                        the mobile app on first launch, persisted to Keychain /
 *                        Keystore). Requests missing this header are rejected
 *                        with 400 before either bucket is consulted.
 *
 * Both layers use an in-memory fixed-window counter. This is sufficient for a
 * single Fargate task; move to a shared store (Redis / DynamoDB+TTL) before
 * scaling horizontally.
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
  const { rateLimitDeviceWindowMs, rateLimitDeviceMax, rateLimitIpWindowMs, rateLimitIpMax } =
    loadConfig().auth;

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
