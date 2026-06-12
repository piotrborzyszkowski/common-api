/**
 * Bake-analysis engine gateway — engine-agnostic wrapper around the analysis
 * implementation.
 *
 * The endpoint never calls a concrete engine directly; it calls analyzeBake()
 * here. The implementation is selected by config.engine.provider so the engine
 * can be swapped (rules → AI/vision → hybrid) without changing the route or the
 * public request/response contract.
 *
 * Engines:
 *   - 'rules' : v1 deterministic, holistic rules engine (services/rulesEngine).
 *   - 'mock'  : minimal, network-free engine for tests/local — always returns
 *               one stable hint so the endpoint flow is assertable.
 *
 * A future 'ai' engine would implement the same signature, read the same
 * StagePhotoInput.imageRef images, and return the same BakeAnalysisResult.
 */
import { loadConfig } from '../config';
import { logger } from '../config/logger';
import {
  BakeAnalysisRequest,
  BakeAnalysisResult,
  BakeStage,
} from '../models/bakeAnalysis';
import { analyzeBakeWithRules } from './rulesEngine';

function analyzeMock(req: BakeAnalysisRequest): BakeAnalysisResult {
  const stages: BakeStage[] = req.stagePhotos.map((p) => p.stage);
  return {
    summary: 'Mock bake analysis result.',
    hints: [
      {
        code: 'open_crumb_overproof',
        severity: 'medium',
        observation: 'Crumb shows oversized, irregular holes (over-open structure).',
        likelyCause: 'Over-fermentation — too much leavening and/or an over-long bulk.',
        suggestedAdjustment:
          'Reduce leavening or shorten the bulk and watch dough cues rather than the clock.',
        confidence: 0.8,
        evidence: { stages: stages.includes('crumb') ? ['crumb'] : [], signals: ['mock'] },
      },
    ],
    warnings: [],
  };
}

/** Dispatches to the configured engine. */
export async function analyzeBake(req: BakeAnalysisRequest): Promise<BakeAnalysisResult> {
  const { provider } = loadConfig().engine;
  if (provider === 'mock') {
    return analyzeMock(req);
  }
  if (provider === 'rules') {
    return analyzeBakeWithRules(req);
  }
  logger.error('Unknown analysis engine', { provider });
  throw new Error(`Unknown analysis engine: ${provider}`);
}
