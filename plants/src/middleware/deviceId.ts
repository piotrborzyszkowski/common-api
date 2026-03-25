import { Request, Response, NextFunction } from 'express';

declare global {
  namespace Express {
    interface Request {
      deviceId: string;
    }
  }
}

export function deviceIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const deviceId = req.headers['x-device-id'] as string | undefined;
  if (!deviceId) {
    res.status(400).json({ error: 'X-Device-Id header is required' });
    return;
  }
  req.deviceId = deviceId;
  next();
}
