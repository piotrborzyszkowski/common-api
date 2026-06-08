import { Router, Request, Response } from 'express';

const router = Router();

// GET /health — no auth required
router.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'baking-api', timestamp: new Date().toISOString() });
});

export default router;
