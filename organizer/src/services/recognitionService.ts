/**
 * Recognition orchestration — ties the feature together:
 *   preprocess image → fetch taxonomy candidates → invoke model → apply
 *   certainty threshold + fallback → (optionally) retry once at higher
 *   resolution → persist resulting taxonomy → return result + telemetry.
 *
 * Keeping this in one service means the HTTP route stays thin and the pipeline
 * is unit-testable without Express.
 *
 * High-resolution retry (feature-flagged):
 *   The cheap first pass downsizes to config.maxImageEdge (384). When that pass
 *   meets the defined *recognition-failure* condition AND the API-side flag
 *   OrganizerRecognitionHighResRetryEnabled is on, we make at most ONE more
 *   attempt at config.maxImageEdgeRetry (1024). The flag defaults to false, so
 *   the baseline single-pass behavior is unchanged unless explicitly enabled
 *   (and the endpoint degrades to single-pass if the flag config can't load).
 */
import { loadConfig, Config } from '../config';
import { logger } from '../config/logger';
import {
  AttemptTelemetry,
  RecognitionResult,
  RecognitionTelemetry,
  RecognizeResponse,
} from '../models/recognition';
import { getFlag, getResolvedFlags } from './featureFlags';
import { preprocessImage } from './imageService';
import { getCandidateSets, CandidateSet, recordRecognition } from './taxonomyService';
import { recognize } from './visionGateway';
import * as metrics from './metrics';

interface Attempt {
  /** Requested max edge for this attempt. */
  maxEdge: number;
  /** Actual dimensions after preprocessing (post aspect-preserving resize). */
  width: number;
  height: number;
  /** True if preprocessing hit the requested cap (more resolution is available). */
  capped: boolean;
  result: RecognitionResult;
  telemetry: AttemptTelemetry;
  /** True when this attempt meets the defined recognition-failure condition. */
  failed: boolean;
}

/**
 * The single, explicit definition of "recognition failed" for retry purposes,
 * derived from the existing response/LLM contract: a malformed/low-confidence
 * fallback, an explicit not-recognized, or a self-reported certainty below the
 * configured acceptance threshold. This is the same condition that produces the
 * safe not-recognized response, so retry triggers exactly when we'd otherwise
 * have returned nothing useful.
 */
function isRecognitionFailure(
  result: RecognitionResult,
  telemetry: AttemptTelemetry,
  minCertainty: number,
): boolean {
  return telemetry.fallback || !result.recognized || result.certainty < minCertainty;
}

async function runAttempt(
  imageBytes: Buffer,
  maxEdge: number,
  candidates: CandidateSet,
  config: Config,
): Promise<Attempt> {
  const processed = await preprocessImage(imageBytes, maxEdge);
  const { result, telemetry } = await recognize({
    imageBase64: processed.buffer.toString('base64'),
    mimeType: processed.mimeType,
    candidates,
  });
  return {
    maxEdge,
    width: processed.width,
    height: processed.height,
    capped: processed.width >= maxEdge || processed.height >= maxEdge,
    result,
    telemetry,
    failed: isRecognitionFailure(result, telemetry, config.minCertainty),
  };
}

/** Emits per-attempt Datadog series (latency, tokens, cost) for one model call. */
function emitAttemptMetrics(attempt: Attempt, which: 'first' | 'retry'): void {
  const tags = {
    provider: attempt.telemetry.provider,
    model: attempt.telemetry.model,
    attempt: which,
  };
  metrics.distribution('recognition.attempt.latency', attempt.telemetry.latencyMs, tags);
  metrics.distribution('recognition.certainty', attempt.result.certainty, tags);
  if (attempt.telemetry.totalTokens != null) {
    metrics.distribution('recognition.tokens.total', attempt.telemetry.totalTokens, tags);
  }
  if (attempt.telemetry.estimatedCostUsd != null) {
    metrics.distribution('recognition.cost_usd', attempt.telemetry.estimatedCostUsd, tags);
  }
}

export async function runRecognition(imageBytes: Buffer): Promise<RecognizeResponse> {
  const config = loadConfig();
  const startedAt = Date.now();

  metrics.increment('recognition.requests.started', { provider: config.vision.provider });

  // Pull reusable category/tag candidates once; both attempts reuse them.
  const candidates = await getCandidateSets();

  // 1. Cheap first pass at maxImageEdge (default 384). This is the baseline.
  const first = await runAttempt(imageBytes, config.maxImageEdge, candidates, config);
  emitAttemptMetrics(first, 'first');

  // 2. Decide whether the flag-guarded high-resolution retry should run. Only
  //    when the first pass failed, the flag is on, the retry edge is genuinely
  //    larger, and the source actually had detail beyond the first-pass cap
  //    (otherwise a bigger box re-sends identical pixels at extra cost).
  const flagEnabled = getFlag('OrganizerRecognitionHighResRetryEnabled');
  const retryEligible =
    first.failed &&
    flagEnabled &&
    config.maxImageEdgeRetry > config.maxImageEdge &&
    first.capped;

  let retry: Attempt | null = null;
  if (retryEligible) {
    logger.info('recognition_retry_triggered', {
      reason: 'first_pass_recognition_failure',
      firstPassMaxEdge: config.maxImageEdge,
      secondPassMaxEdge: config.maxImageEdgeRetry,
      firstCertainty: first.result.certainty,
      flagEnabled,
      flagSource: getResolvedFlags().usedDefaults ? 'default' : 'remote',
    });
    metrics.increment('recognition.retry.triggered', {
      provider: config.vision.provider,
      flag_enabled: flagEnabled,
    });
    retry = await runAttempt(imageBytes, config.maxImageEdgeRetry, candidates, config);
    emitAttemptMetrics(retry, 'retry');
  }

  // 3. Choose the returned attempt: the retry only "wins" if it actually
  //    recovered; otherwise keep the (cheaper) first-pass result as the final
  //    answer. At most one retry ever runs.
  const chosen = retry && !retry.failed ? retry : first;
  const resolutionPath: 'first-pass' | 'second-pass' =
    chosen === retry ? 'second-pass' : 'first-pass';
  metrics.increment('recognition.resolution', {
    provider: config.vision.provider,
    path: resolutionPath,
  });

  const retryTelemetry = {
    flagEnabled,
    triggered: retry != null,
    resolutionPath,
    firstPassMaxEdge: config.maxImageEdge,
    secondPassMaxEdge: retry ? config.maxImageEdgeRetry : null,
    firstAttemptLatencyMs: first.telemetry.latencyMs,
    retryAttemptLatencyMs: retry ? retry.telemetry.latencyMs : null,
    endToEndLatencyMs: Date.now() - startedAt,
    firstAttemptCertainty: first.result.certainty,
    retryAttemptCertainty: retry ? retry.result.certainty : null,
  };

  function finalize(result: RecognitionResult): RecognizeResponse {
    const telemetry: RecognitionTelemetry = { ...chosen.telemetry, retry: retryTelemetry };
    metrics.distribution('recognition.latency', retryTelemetry.endToEndLatencyMs, {
      provider: telemetry.provider,
      model: telemetry.model,
      resolution_path: resolutionPath,
    });
    return { result, telemetry };
  }

  // 4. Fail safe when the chosen attempt still didn't clear the bar — never
  //    present a shaky label as confident, and don't pollute the taxonomy.
  if (chosen.failed) {
    const safe: RecognitionResult = {
      recognized: false,
      suggestedName: null,
      category: null,
      tags: [],
      certainty: chosen.result.certainty,
    };
    logger.info('recognition_below_threshold', {
      certainty: chosen.result.certainty,
      minCertainty: config.minCertainty,
      fallback: chosen.telemetry.fallback,
      provider: chosen.telemetry.provider,
      model: chosen.telemetry.model,
      retryTriggered: retryTelemetry.triggered,
      resolutionPath,
    });
    metrics.increment('recognition.requests.completed', {
      provider: chosen.telemetry.provider,
      model: chosen.telemetry.model,
      outcome: 'not_recognized',
      resolution_path: resolutionPath,
      retried: retryTelemetry.triggered,
    });
    metrics.increment('recognition.outcome', {
      outcome: 'not_recognized',
      provider: chosen.telemetry.provider,
    });
    return finalize(safe);
  }

  // 5. Persist the accepted taxonomy values (best-effort, non-blocking failure).
  await recordRecognition(chosen.result.category, chosen.result.tags);

  // 6. Emit rich telemetry for debugging + economics.
  logger.info('recognition_complete', {
    provider: chosen.telemetry.provider,
    model: chosen.telemetry.model,
    promptTokens: chosen.telemetry.promptTokens,
    completionTokens: chosen.telemetry.completionTokens,
    totalTokens: chosen.telemetry.totalTokens,
    estimatedCostUsd: chosen.telemetry.estimatedCostUsd,
    latencyMs: chosen.telemetry.latencyMs,
    endToEndLatencyMs: retryTelemetry.endToEndLatencyMs,
    certainty: chosen.telemetry.certainty,
    category: chosen.result.category,
    tagCount: chosen.result.tags.length,
    retryTriggered: retryTelemetry.triggered,
    resolutionPath,
  });
  metrics.increment('recognition.requests.completed', {
    provider: chosen.telemetry.provider,
    model: chosen.telemetry.model,
    outcome: 'recognized',
    resolution_path: resolutionPath,
    retried: retryTelemetry.triggered,
  });
  metrics.increment('recognition.outcome', {
    outcome: 'recognized',
    provider: chosen.telemetry.provider,
  });

  return finalize(chosen.result);
}
