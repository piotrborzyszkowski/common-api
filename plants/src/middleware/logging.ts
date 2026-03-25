import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { logger } from '../config/logger';

export function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    const deviceIdRaw = req.headers['x-device-id'] as string | undefined;
    const deviceIdHash = deviceIdRaw
      ? crypto.createHash('sha256').update(deviceIdRaw).digest('hex').substring(0, 12)
      : 'anonymous';

    logger.info('request', {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: duration,
      deviceIdHash,
    });
  });

  next();
}
