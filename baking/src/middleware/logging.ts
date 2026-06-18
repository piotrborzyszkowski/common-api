import { Request, Response, NextFunction } from 'express';
import { logger } from '../config/logger';

export function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();

  res.on('finish', () => {
    logger.info('request', {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: Date.now() - start,
      appKey: req.appKeyFingerprint || 'none',
    });
  });

  next();
}
