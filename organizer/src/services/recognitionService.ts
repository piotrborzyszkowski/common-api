/**
 * Recognition orchestration — ties the feature together:
 *   preprocess image → fetch taxonomy candidates → invoke model → apply
 *   certainty threshold + fallback → persist resulting taxonomy → return
 *   result + telemetry.
 *
 * Keeping this in one service means the HTTP route stays thin and the pipeline
 * is unit-testable without Express.
 */
import { loadConfig } from '../config';
import { logger } from '../config/logger';
import { RecognizeResponse } from '../models/recognition';
import { preprocessImage } from './imageService';
import { getCandidateSets, recordRecognition } from './taxonomyService';
import { recognize } from './visionGateway';

export async function runRecognition(imageBytes: Buffer): Promise<RecognizeResponse> {
  const config = loadConfig();

  // 1. Downsize to <= maxEdge while preserving aspect ratio.
  const processed = await preprocessImage(imageBytes, config.maxImageEdge);

  // 2. Pull reusable category/tag candidates for the prompt.
  const candidates = await getCandidateSets();

  // 3. Invoke the configured vision model.
  const { result, telemetry } = await recognize({
    imageBase64: processed.buffer.toString('base64'),
    mimeType: processed.mimeType,
    candidates,
  });

  // 4. Fail safe on low confidence or fallback parse — never present a shaky
  //    label as a confident recognition, and don't pollute the taxonomy.
  if (telemetry.fallback || result.certainty < config.minCertainty || !result.recognized) {
    const safe = {
      recognized: false,
      suggestedName: null,
      category: null,
      tags: [],
      certainty: result.certainty,
    };
    logger.info('recognition_below_threshold', {
      certainty: result.certainty,
      minCertainty: config.minCertainty,
      fallback: telemetry.fallback,
      provider: telemetry.provider,
      model: telemetry.model,
    });
    return { result: safe, telemetry };
  }

  // 5. Persist the accepted taxonomy values (best-effort, non-blocking failure).
  await recordRecognition(result.category, result.tags);

  // 6. Emit rich telemetry for debugging + economics.
  logger.info('recognition_complete', {
    provider: telemetry.provider,
    model: telemetry.model,
    promptTokens: telemetry.promptTokens,
    completionTokens: telemetry.completionTokens,
    totalTokens: telemetry.totalTokens,
    estimatedCostUsd: telemetry.estimatedCostUsd,
    latencyMs: telemetry.latencyMs,
    certainty: telemetry.certainty,
    category: result.category,
    tagCount: result.tags.length,
  });

  return { result, telemetry };
}
