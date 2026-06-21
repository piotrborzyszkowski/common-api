/**
 * Shared error handling for the organizer feature area.
 *
 * Routes throw (or pass to next) ApiError instances; the errorHandler
 * middleware turns them into consistent JSON responses. Unknown errors become
 * a generic 500 so internals never leak to clients.
 */
import { Request, Response, NextFunction } from 'express';
import { logger } from './config/logger';

export class ApiError extends Error {
  statusCode: number;
  /** Stable machine-readable code for clients. */
  code: string;
  details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  static badRequest(message: string, details?: unknown): ApiError {
    return new ApiError(400, 'bad_request', message, details);
  }

  static unauthorized(message = 'Unauthorized'): ApiError {
    return new ApiError(401, 'unauthorized', message);
  }

  static tooManyRequests(message = 'Rate limit exceeded'): ApiError {
    return new ApiError(429, 'rate_limited', message);
  }

  static payloadTooLarge(message = 'Payload too large'): ApiError {
    return new ApiError(413, 'payload_too_large', message);
  }

  static upstream(message = 'Upstream model error', details?: unknown): ApiError {
    return new ApiError(502, 'upstream_error', message, details);
  }

  /**
   * Endpoint exists but is gated off by an API-side feature flag. A typed,
   * stable response (vs hiding the route) so clients can detect availability
   * explicitly rather than inferring it from a 404.
   */
  static featureDisabled(message = 'Feature is disabled'): ApiError {
    return new ApiError(403, 'feature_disabled', message);
  }
}

/** Wraps an async route handler so thrown/rejected errors reach errorHandler. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof ApiError) {
    if (err.statusCode >= 500) {
      logger.error('API error', { code: err.code, message: err.message, details: err.details });
    } else {
      logger.warn('API error', { code: err.code, message: err.message });
    }
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  logger.error('Unhandled error', { message: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error', code: 'internal_error' });
}
