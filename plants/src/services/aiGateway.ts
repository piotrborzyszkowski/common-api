import { logger } from '../config/logger';
import { AiPendingResult } from './dynamoService';

/**
 * Stub AI gateway service.
 *
 * In production this would orchestrate the full AI pipeline:
 *   image + optional voice/text → pre-filter → recognition → reasoning
 *
 * For now it returns a mock result so the endpoint flow is complete.
 *
 * LEGACY: this backs the older /v2/plants/:plantId/analyze flow only. The
 * real AI endpoints (identify / suggest / care-plan) live in aiService.ts
 * behind /v2/ai/* — new client work should target those.
 */
export async function runAiAnalysisPipeline(
  _plantId: string,
  _imageUrl?: string,
  _textInput?: string,
): Promise<AiPendingResult['result']> {
  logger.info('Running AI analysis pipeline (stub)');

  // Simulate async work
  return {
    recognitionStatus: 'recognized',
    species: [
      { name: 'Ficus elastica', confidencePct: 72 },
      { name: 'Ficus lyrata', confidencePct: 18 },
    ],
    condition: {
      status: 'stressed',
      summary: 'Lower leaves yellowing; likely overwatering.',
      urgencyLevel: 'medium',
    },
    actions: [
      { code: 'adjust_watering', label: 'Water less often' },
      { code: 'move_to_light', label: 'Move to brighter location' },
    ],
  };
}
