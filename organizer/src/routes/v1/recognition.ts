/**
 * Organizer recognition routes (v1).
 *
 * Route namespace: mounted at /v1/recognition by app.ts.
 *
 * This is the place to add future organizer recognition endpoints — e.g.
 * moderation, enrichment, batch, or recognition variants. They all share the
 * app-auth + rate-limit middleware applied here and the services in
 * src/services. Add new handlers to this router (or a sibling router under
 * routes/v1 mounted from app.ts) rather than reshaping the pipeline.
 */
import { Router, Request, Response } from 'express';
import { appAuthMiddleware } from '../../middleware/appAuth';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { asyncHandler } from '../../errors';
import { loadConfig } from '../../config';
import { parseRecognizeRequest } from '../../models/recognition';
import { runRecognition } from '../../services/recognitionService';

const router = Router();

// All recognition endpoints require a valid app key, then rate-limit per key.
router.use(appAuthMiddleware);
router.use(rateLimitMiddleware);

// POST /v1/recognition/recognize
// Body: { image: <base64 | data-URI>, mimeType?: string }
router.post(
  '/recognize',
  asyncHandler(async (req: Request, res: Response) => {
    const { maxUploadBytes } = loadConfig();
    const { buffer } = parseRecognizeRequest(req.body, maxUploadBytes);

    const response = await runRecognition(buffer);
    res.status(200).json(response);
  }),
);

export default router;
