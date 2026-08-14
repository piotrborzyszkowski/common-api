/**
 * /v2/ai — AI endpoints (contract v4).
 *
 *   POST /v2/ai/identify       — identify a plant the user HAS (photo/text/voice)
 *   POST /v2/ai/suggest        — recommend plants for an area ("want" mode)
 *   POST /v2/ai/plant-profile  — full care profile for one named plant
 *   POST /v2/ai/interpret-location — free-text description → structured conditions
 *   POST /v2/ai/care-plan      — generate a reminder schedule for one plant
 *   POST /v2/ai/transcribe     — voice note → editable text
 *
 * All endpoints sit behind Cognito auth. The first five share one per-user daily
 * quota counted in CALLS (the cost-control gate for the most expensive feature in
 * the product). /transcribe is metered separately, in SECONDS OF AUDIO per day:
 * dictating a description is a precursor to an identify or suggest call that
 * already costs a call, so charging it against the same pool would make one user
 * action cost two units and price voice input as a luxury.
 *
 * Ordering inside each handler is deliberate: cheap validation → photo/audio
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
  transcribeAudio,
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
import { AudioContainer, AudioDecodeError, measureAudio } from '../../services/audioService';
import { AudioMediaType, TranscribePurpose } from '../../llm/types';

const router = Router();
router.use(cognitoAuthMiddleware);
router.use(requireEntitlement('plants'));

const ALLOWED_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const AI_QUOTA_RESOURCE = 'AI_V2';
/** Separate meter, separate key: seconds of audio, not calls. */
const TRANSCRIBE_QUOTA_RESOURCE = 'AI_TRANSCRIBE_SECONDS_V2';

/**
 * What the clients actually record (expo-audio, RecordingPresets.HIGH_QUALITY):
 * MPEG-4/AAC on iOS and Android, WebM/Opus on web. `audio/m4a` is the same
 * container under the name some clients label it with. Anything else is rejected
 * rather than sniffed from the bytes.
 */
const AUDIO_MEDIA_TYPES: Record<string, { mediaType: AudioMediaType; container: AudioContainer }> =
  {
    'audio/mp4': { mediaType: 'audio/mp4', container: 'mp4' },
    'audio/m4a': { mediaType: 'audio/mp4', container: 'mp4' },
    'audio/x-m4a': { mediaType: 'audio/mp4', container: 'mp4' },
    'audio/webm': { mediaType: 'audio/webm', container: 'webm' },
  };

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
  // Media we cannot decode is the client's problem, not an upstream failure.
  if (err instanceof ImageDecodeError || err instanceof AudioDecodeError) {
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

// ──────────────────── F6 — POST /v2/ai/transcribe ────────────────────

/**
 * Validates the audio fields. Returns the resolved container, or an error message.
 *
 * `durationSeconds` is accepted but never believed: the client knows it from the
 * recorder, which makes it a useful hint and a useless meter. What gets charged
 * is measured from the file — see audioService.
 */
interface ParsedAudio {
  base64: string;
  mediaType: AudioMediaType;
  container: AudioContainer;
  /** The client's `durationSeconds` — a hint, never the billed length. */
  claimedSeconds?: number;
  purpose?: TranscribePurpose;
}

function parseAudio(
  body: Record<string, unknown>,
): { ok: true; value: ParsedAudio } | { ok: false; error: string } {
  const { audioBase64, mediaType, durationSeconds, purpose } = body;

  if (typeof audioBase64 !== 'string' || audioBase64.length === 0) {
    return { ok: false, error: 'audioBase64 must be a non-empty base64 string' };
  }
  const maxBytes = loadAiConfig().maxAudioBase64Bytes;
  if (audioBase64.length > maxBytes) {
    return {
      ok: false,
      error: `audioBase64 exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`,
    };
  }

  const resolved = typeof mediaType === 'string' ? AUDIO_MEDIA_TYPES[mediaType] : undefined;
  if (!resolved) {
    return {
      ok: false,
      error: `mediaType is required and must be one of: ${Object.keys(AUDIO_MEDIA_TYPES).join(', ')}`,
    };
  }

  if (
    durationSeconds !== undefined &&
    (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds < 0)
  ) {
    return { ok: false, error: 'durationSeconds must be a non-negative number' };
  }

  if (purpose !== undefined && purpose !== 'have' && purpose !== 'want') {
    return { ok: false, error: 'purpose must be one of: have, want' };
  }

  return {
    ok: true,
    value: {
      base64: audioBase64,
      mediaType: resolved.mediaType,
      container: resolved.container,
      claimedSeconds: durationSeconds as number | undefined,
      purpose: purpose as TranscribePurpose | undefined,
    },
  };
}

router.post('/transcribe', async (req: Request, res: Response) => {
  const cfg = loadAiConfig();
  let charged = 0;

  try {
    const body = (req.body || {}) as Record<string, unknown>;

    const audio = parseAudio(body);
    if (!audio.ok) return res.status(400).json({ error: audio.error });

    const locale = takeLocale(body, res);
    if (locale === undefined) return;

    // Decode and measure before the quota gate: undecodable audio is a client
    // error and must not cost the user any of their allowance.
    const measured = measureAudio(
      audio.value.base64,
      audio.value.container,
      audio.value.claimedSeconds,
    );
    if (measured.seconds > cfg.maxAudioSeconds) {
      return res.status(400).json({
        error: `Recording is longer than the ${cfg.maxAudioSeconds}s limit`,
      });
    }
    if (measured.source === 'estimated') {
      // Worth watching: it means a container reached us with no duration in it,
      // and the charge fell back to an approximation.
      logger.info('Audio duration estimated from byte length', {
        endpoint: 'transcribe',
        mediaType: audio.value.mediaType,
        bytes: Math.floor((audio.value.base64.length * 3) / 4),
        seconds: Number(measured.seconds.toFixed(1)),
      });
    }

    // Charged in whole seconds so the meter is legible to a human reading the
    // quota row, and rounded up so a burst of 0.4 s taps cannot be free.
    charged = Math.max(1, Math.ceil(measured.seconds));
    const quota = await dynamo.checkAndIncrementQuota(
      req.userId,
      TRANSCRIBE_QUOTA_RESOURCE,
      cfg.transcribeDailySeconds,
      charged,
    );
    if (!quota.allowed) {
      charged = 0;
      return res.status(429).json({
        error: 'Daily voice transcription limit exceeded',
        used: quota.used,
        limit: quota.limit,
        unit: 'seconds',
      });
    }

    const result = await transcribeAudio({
      audio: measured.buffer,
      mediaType: audio.value.mediaType,
      durationSeconds: measured.seconds,
      purpose: audio.value.purpose,
      locale,
    });

    return res.status(200).json(result);
  } catch (err) {
    // The user got no transcript out of an upstream failure, so give the seconds
    // back. A refusal (422) is not refunded: the engine did the work and rejected
    // the recording. Best-effort — a failed refund must not mask the real error.
    if (charged > 0 && !(err instanceof AiRefusalError)) {
      try {
        await dynamo.releaseQuota(req.userId, TRANSCRIBE_QUOTA_RESOURCE, charged);
      } catch (refundErr) {
        logger.warn('Failed to release transcription quota', {
          userId: req.userId,
          seconds: charged,
          error: (refundErr as Error).message,
        });
      }
    }
    return handleAiError(res, err, 'transcribe');
  }
});

export default router;
