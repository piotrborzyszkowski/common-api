import { Router, Request, Response } from 'express';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import * as dynamo from '../../services/dynamoService';
import { runAiAnalysisPipeline } from '../../services/aiGateway';
import { logger } from '../../config/logger';

const router = Router();
router.use(cognitoAuthMiddleware);
router.use(requireEntitlement('plants'));

const AI_ANALYSIS_DAILY_LIMIT = parseInt(process.env.AI_ANALYSIS_DAILY_LIMIT || '10', 10);

// POST /plants/:plantId/analyze
router.post('/:plantId/analyze', async (req: Request, res: Response) => {
  try {
    const { plantId } = req.params;
    const userId = req.userId;

    // 1. Validate plant ownership
    const plant = await dynamo.getPlant(userId, plantId);
    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    // 2. Check & update quota atomically
    const quota = await dynamo.checkAndIncrementQuota(userId, 'AI_ANALYSIS', AI_ANALYSIS_DAILY_LIMIT);
    if (!quota.allowed) {
      return res.status(429).json({
        error: 'Daily AI analysis quota exceeded',
        used: quota.used,
        limit: quota.limit,
      });
    }

    // 3. Run AI pipeline
    const { imageUrl, textInput } = req.body;
    const aiResult = await runAiAnalysisPipeline(plantId, imageUrl, textInput);

    // 4. Write pending result to temp table
    const pending = await dynamo.writePendingAiResult(userId, plantId, aiResult);

    // 5. Return result to frontend
    return res.status(200).json({
      plantId,
      result: aiResult,
      pending: {
        createdAt: pending.createdAt,
        expiresAt: new Date(pending.expiresAt * 1000).toISOString(),
      },
    });
  } catch (err) {
    logger.error('AI analysis failed', { error: (err as Error).message });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /plants/:plantId/analysis/decision
router.post('/:plantId/analysis/decision', async (req: Request, res: Response) => {
  try {
    const { plantId } = req.params;
    const userId = req.userId;
    const { decision } = req.body;

    if (!decision || !['accept', 'reject'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be "accept" or "reject"' });
    }

    // 1. Validate plant ownership
    const plant = await dynamo.getPlant(userId, plantId);
    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    // 2. Read pending AI result
    const pending = await dynamo.getPendingAiResult(userId, plantId);
    if (!pending) {
      return res.status(404).json({ error: 'No pending AI analysis found (may have expired)' });
    }

    if (decision === 'accept') {
      // 3a. Apply AI result to plant state in main table
      const updated = await dynamo.applyAiResultToPlant(userId, plantId, pending.result);

      // Clean up pending record
      await dynamo.deletePendingAiResult(userId, plantId);

      return res.status(200).json(updated);
    } else {
      // 3b. Reject — just delete the pending record
      await dynamo.deletePendingAiResult(userId, plantId);

      return res.status(200).json({ plantId, decision: 'rejected' });
    }
  } catch (err) {
    logger.error('AI decision failed', { error: (err as Error).message });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
