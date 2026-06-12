/**
 * Bake-analysis routes (v1).
 *
 * Route namespace: mounted at /v1/bake-analysis by app.ts.
 *
 * The single v1 endpoint accepts a bread recipe plus stage-tagged photos and
 * returns holistic, actionable hints. It is SYNCHRONOUS in v1, but the response
 * envelope (analysisId + status + generatedAt) is shaped so a future async job
 * model can return status: "processing" and let the client poll a sibling
 * GET /v1/bake-analysis/:analysisId — without breaking this contract.
 *
 * Why synchronous for v1: the engine is a lightweight, in-process rules engine
 * (no pixel decoding, no model calls), so latency is negligible and the simpler
 * client flow wins. Revisit if/when a heavy vision engine is wired in.
 */
import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { appAuthMiddleware } from '../../middleware/appAuth';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { asyncHandler } from '../../errors';
import { loadConfig } from '../../config';
import {
  parseBakeAnalysisRequest,
  BakeAnalysisResponse,
  BakeStage,
} from '../../models/bakeAnalysis';
import { analyzeBake } from '../../services/analysisEngine';

const router = Router();

// Optional gates (no-ops unless configured — see middleware + README).
router.use(appAuthMiddleware);
router.use(rateLimitMiddleware);

// POST /v1/bake-analysis
router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const request = parseBakeAnalysisRequest(req.body);
    const result = await analyzeBake(request);

    const { engine } = loadConfig();
    const stagesAnalyzed = Array.from(
      new Set<BakeStage>(request.stagePhotos.map((p) => p.stage)),
    );

    const response: BakeAnalysisResponse = {
      analysisId: uuidv4(),
      status: 'completed',
      generatedAt: new Date().toISOString(),
      engine: { name: engine.provider, version: engine.version },
      stagesAnalyzed,
      result,
    };

    res.status(200).json(response);
  }),
);

export default router;
