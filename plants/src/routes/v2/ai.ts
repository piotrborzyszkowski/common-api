/**
 * /v2/ai — AI endpoints (contract v4).
 *
 *   POST /v2/ai/identify       — identify a plant the user HAS (photo/text/voice)
 *   POST /v2/ai/suggest        — recommend plants for an area ("want" mode)
 *   POST /v2/ai/plant-profile  — full care profile for one named plant
 *   POST /v2/ai/interpret-location — free-text description → structured conditions
 *   POST /v2/ai/care-plan      — generate a reminder schedule for one plant
 *
 * All endpoints sit behind Cognito auth and a shared per-user daily quota (the
 * cost-control gate for the most expensive feature in the product).
 *
 * Ordering inside each handler is deliberate: cheap validation → photo
 * preprocessing → quota → model call. Nothing that can fail on the client's
 * input is allowed to consume quota.
 *
 * Error envelope is always { "error": "<message>" }:
 *   400 validation · 401 auth (middleware) · 422 model refusal ·
 *   429 daily quota exceeded · 502 upstream AI failure.
 */
import { Router, Request, Response } from 'express';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import * as dynamo from '../../services/dynamoService';
import {
  AiRefusalError,
  AiUpstreamError,
  generateCarePlan,
  getPlantProfile,
  identifyPlant,
  interpretLocation,
  suggestPlantsForArea,
} from '../../services/aiService';
import { loadAiConfig } from '../../config/ai';
import { logger } from '../../config/logger';
import {
  parseConditions,
  parseConstraints,
  parseInterpretInput,
  parseLocale,
  parsePlacement,
  parseProfileTarget,
} from '../../llm/validation';
import { downsizePhoto, ImageDecodeError, ProcessedPhoto } from '../../services/imageService';

const router = Router();
router.use(cognitoAuthMiddleware);
router.use(requireEntitlement('plants'));

const ALLOWED_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const AI_QUOTA_RESOURCE = 'AI_V2';

/**
 * Validates the optional photo fields shared by identify/suggest.
 * Returns an error message, or null when valid.
 */
function validatePhoto(body: Record<string, unknown>): string | null {
  const { photoBase64, mediaType } = body;
  if (photoBase64 === undefined) {
    return mediaType !== undefined ? 'mediaType requires photoBase64' : null;
  }
  if (typeof photoBase64 !== 'string' || photoBase64.length === 0) {
    return 'photoBase64 must be a non-empty base64 string';
  }
  if (photoBase64.length > loadAiConfig().maxPhotoBase64Bytes) {
    return 'photoBase64 exceeds the 10 MB limit';
  }
  if (typeof mediaType !== 'string' || !ALLOWED_MEDIA_TYPES.includes(mediaType)) {
    return `mediaType is required with photoBase64 and must be one of: ${ALLOWED_MEDIA_TYPES.join(', ')}`;
  }
  return null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/**
 * Reads and validates `locale`, defaulting to English. Validated rather than
 * passed through because it is interpolated into the prompt; see parseLocale.
 * Returns undefined when the response has already been written.
 */
function takeLocale(body: Record<string, unknown>, res: Response): string | undefined {
  const parsed = parseLocale(body.locale);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return undefined;
  }
  return parsed.value ?? 'en';
}

/**
 * Downsizes an optional photo before it reaches the model, so a 12 MP phone
 * upload isn't billed as one. Returns undefined when no photo was sent.
 *
 * Runs before the quota gate: an undecodable photo is a client error and must not
 * consume the user's daily allowance.
 */
async function processPhoto(
  photoBase64: string | undefined,
  endpoint: string,
): Promise<ProcessedPhoto | undefined> {
  if (!photoBase64) return undefined;

  const cfg = loadAiConfig();
  const processed = await downsizePhoto(photoBase64, cfg.maxImageEdge, cfg.imageQuality);
  logger.info('AI photo downsized', {
    endpoint,
    maxEdge: cfg.maxImageEdge,
    width: processed.width,
    height: processed.height,
    originalBytes: processed.originalBytes,
    processedBytes: processed.processedBytes,
  });
  return processed;
}

/**
 * Shared quota gate. Returns true when the request may proceed; otherwise the
 * 429 response has already been written.
 */
async function checkQuota(req: Request, res: Response): Promise<boolean> {
  const quota = await dynamo.checkAndIncrementQuota(
    req.userId,
    AI_QUOTA_RESOURCE,
    loadAiConfig().dailyLimit,
  );
  if (!quota.allowed) {
    res.status(429).json({
      error: 'Daily AI quota exceeded',
      used: quota.used,
      limit: quota.limit,
    });
    return false;
  }
  return true;
}

function handleAiError(res: Response, err: unknown, endpoint: string): Response {
  // A photo we cannot decode is the client's problem, not an upstream failure.
  if (err instanceof ImageDecodeError) {
    return res.status(400).json({ error: err.message });
  }
  if (err instanceof AiRefusalError) {
    return res.status(422).json({ error: 'The AI could not process this request' });
  }
  if (err instanceof AiUpstreamError) {
    return res.status(502).json({ error: 'AI service unavailable' });
  }
  logger.error(`AI ${endpoint} failed`, { error: (err as Error).message });
  return res.status(500).json({ error: 'Internal server error' });
}

// ──────────────────── F1 — POST /v2/ai/identify ────────────────────

router.post('/identify', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const photoError = validatePhoto(body);
    if (photoError) {
      return res.status(400).json({ error: photoError });
    }

    const photoBase64 = str(body.photoBase64);
    const textNote = str(body.textNote);
    const voiceTranscript = str(body.voiceTranscript);
    if (!photoBase64 && !textNote && !voiceTranscript) {
      return res
        .status(400)
        .json({ error: 'Provide at least one of photoBase64, textNote, voiceTranscript' });
    }

    const conditions = parseConditions(body.conditions);
    if (!conditions.ok) return res.status(400).json({ error: conditions.error });

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    const photo = await processPhoto(photoBase64, 'identify');

    if (!(await checkQuota(req, res))) return;

    const result = await identifyPlant({
      photoBase64: photo?.base64,
      mediaType: photo?.mediaType,
      textNote,
      voiceTranscript,
      areaName: str(body.areaName),
      areaDescription: str(body.areaDescription),
      climateContext: str(body.climateContext),
      conditions: conditions.value,
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    return handleAiError(res, err, 'identify');
  }
});

// ──────────────────── F2 — POST /v2/ai/suggest ────────────────────

router.post('/suggest', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const photoError = validatePhoto(body);
    if (photoError) {
      return res.status(400).json({ error: photoError });
    }

    if (
      body.existingPlants !== undefined &&
      (!Array.isArray(body.existingPlants) ||
        body.existingPlants.some((p) => typeof p !== 'string'))
    ) {
      return res.status(400).json({ error: 'existingPlants must be an array of strings' });
    }

    const conditions = parseConditions(body.conditions);
    if (!conditions.ok) return res.status(400).json({ error: conditions.error });

    const placement = parsePlacement(body.placement, conditions.value?.setting);
    if (!placement.ok) return res.status(400).json({ error: placement.error });

    const constraints = parseConstraints(body.constraints);
    if (!constraints.ok) return res.status(400).json({ error: constraints.error });

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    const photo = await processPhoto(str(body.photoBase64), 'suggest');

    if (!(await checkQuota(req, res))) return;

    const result = await suggestPlantsForArea({
      photoBase64: photo?.base64,
      mediaType: photo?.mediaType,
      areaName: str(body.areaName),
      areaDescription: str(body.areaDescription),
      existingPlants: body.existingPlants as string[] | undefined,
      textNote: str(body.textNote),
      voiceTranscript: str(body.voiceTranscript),
      climateContext: str(body.climateContext),
      conditions: conditions.value,
      placement: placement.value,
      constraints: constraints.value,
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    return handleAiError(res, err, 'suggest');
  }
});

// ──────────────── F4 — POST /v2/ai/plant-profile ────────────────

router.post('/plant-profile', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const target = parseProfileTarget(body);
    if (!target.ok) return res.status(400).json({ error: target.error });

    const conditions = parseConditions(body.conditions);
    if (!conditions.ok) return res.status(400).json({ error: conditions.error });

    const placement = parsePlacement(body.placement, conditions.value?.setting);
    if (!placement.ok) return res.status(400).json({ error: placement.error });

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    if (!(await checkQuota(req, res))) return;

    const result = await getPlantProfile({
      ...target.value,
      conditions: conditions.value,
      placement: placement.value,
      climateContext: str(body.climateContext),
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    return handleAiError(res, err, 'plant-profile');
  }
});

// ──────────── F5 — POST /v2/ai/interpret-location ────────────

router.post('/interpret-location', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const parsed = parseInterpretInput(body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const target = parsed.value!;

    // For scope 'area' the caller may pass the already-known general conditions
    // as the baseline the description is relative to.
    const generalConditions = parseConditions(body.generalConditions);
    if (!generalConditions.ok) {
      return res.status(400).json({ error: `generalConditions: ${generalConditions.error}` });
    }

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    if (!(await checkQuota(req, res))) return;

    const result = await interpretLocation({
      ...target,
      generalConditions: generalConditions.value,
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    return handleAiError(res, err, 'interpret-location');
  }
});

// ──────────────────── F3 — POST /v2/ai/care-plan ────────────────────

router.post('/care-plan', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const plant = body.plant;
    if (typeof plant !== 'object' || plant === null || Array.isArray(plant)) {
      return res.status(400).json({ error: 'plant must be a non-null object' });
    }
    if (
      body.area !== undefined &&
      body.area !== null &&
      (typeof body.area !== 'object' || Array.isArray(body.area))
    ) {
      return res.status(400).json({ error: 'area must be an object or null' });
    }
    if (body.existingReminders !== undefined && !Array.isArray(body.existingReminders)) {
      return res.status(400).json({ error: 'existingReminders must be an array' });
    }

    const conditions = parseConditions(body.conditions);
    if (!conditions.ok) return res.status(400).json({ error: conditions.error });

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    if (!(await checkQuota(req, res))) return;

    const result = await generateCarePlan({
      plant: plant as Record<string, unknown>,
      area: (body.area as Record<string, unknown> | null | undefined) ?? null,
      existingReminders: body.existingReminders as unknown[] | undefined,
      climateContext: str(body.climateContext),
      conditions: conditions.value,
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    return handleAiError(res, err, 'care-plan');
  }
});

export default router;
