/**
 * Request/response contracts for Bread Baking Assistant bake analysis.
 *
 * THIS FILE IS THE PUBLIC CONTRACT. It is deliberately decoupled from the
 * analysis engine (services/analysisEngine) so the engine can evolve from the
 * v1 deterministic rules into AI/vision without breaking the mobile client.
 *
 * Validators are hand-written (no schema library) to stay proportionate with
 * the rest of common-api, which validates inline. parseBakeAnalysisRequest
 * returns a normalized request or throws ApiError.badRequest with a `details`
 * array of per-field problems the client can surface directly.
 */
import { ApiError } from '../errors';
import { loadConfig } from '../config';

// ──────────────────────────── Stage taxonomy ────────────────────────────────

/**
 * Canonical baking-stage identifiers. These align with the existing app's
 * stage-based photo-capture flow. Clients send these snake_case ids; the
 * `STAGE_LABELS` map gives a human label for UI/echo.
 */
export const BAKE_STAGES = [
  'mix',
  'after_kneading',
  'after_bulk',
  'shaped',
  'before_baking',
  'scoring',
  'baked',
  'crumb',
] as const;

export type BakeStage = (typeof BAKE_STAGES)[number];

export const STAGE_LABELS: Record<BakeStage, string> = {
  mix: 'Mix',
  after_kneading: 'After kneading',
  after_bulk: 'After bulk',
  shaped: 'Shaped',
  before_baking: 'Before baking',
  scoring: 'Scoring',
  baked: 'Baked',
  crumb: 'Crumb',
};

const STAGE_SET = new Set<string>(BAKE_STAGES);

// ──────────────────────────── Request contract ──────────────────────────────

export type LeaveningType = 'sourdough' | 'commercial_yeast' | 'mixed';

export interface FlourComponent {
  /** e.g. "bread", "whole_wheat", "rye". Freeform in v1. */
  type: string;
  grams?: number;
  /** Baker's percentage of this flour relative to total flour. */
  percent?: number;
}

export interface BreadRecipe {
  name?: string;
  /** e.g. "sourdough", "yeasted", "ciabatta". Freeform in v1. */
  breadType?: string;
  flours?: FlourComponent[];
  /** Total water as a baker's percentage of flour weight. */
  hydrationPct?: number;
  leavening?: {
    type?: LeaveningType;
    /** Levain or yeast amount as a baker's percentage. */
    amountPct?: number;
  };
  saltPct?: number;
  bulkFermentation?: { durationMin?: number; temperatureC?: number };
  proof?: {
    durationMin?: number;
    temperatureC?: number;
    method?: 'room' | 'fridge';
  };
  bake?: { temperatureC?: number; durationMin?: number; steam?: boolean };
  notes?: string;
}

/**
 * A reference to a single staged photo. The image is carried as a reference
 * (`url`) or inline (`base64`) — NOT multipart — so the JSON contract is stable
 * regardless of how/where photos are stored. The v1 rules engine does not
 * decode pixels; a future vision engine reads the same field without a contract
 * change. `caption` carries any baker-noted observation about this specific
 * photo and IS used by the v1 engine.
 */
export interface StagePhotoInput {
  stage: BakeStage;
  imageRef: { url?: string; base64?: string; mimeType?: string };
  caption?: string;
}

export interface BakeMetadata {
  ambientTemperatureC?: number;
  ambientHumidityPct?: number;
  altitudeM?: number;
  ovenType?: 'deck' | 'convection' | 'dutch_oven' | 'home';
  experienceLevel?: 'beginner' | 'intermediate' | 'advanced';
  /** Free-text issues the baker already noticed, e.g. "holes too large". */
  observations?: string[];
}

export interface BakeAnalysisRequest {
  recipe: BreadRecipe;
  stagePhotos: StagePhotoInput[];
  metadata?: BakeMetadata;
}

// ──────────────────────────── Response contract ─────────────────────────────

export type HintSeverity = 'info' | 'low' | 'medium' | 'high';

export interface BakeHint {
  /**
   * Stable taxonomy code when the engine maps the issue to a known pattern
   * (e.g. "open_crumb_overproof"); null for freeform/novel observations.
   * Clients should treat unknown codes gracefully — the taxonomy will grow.
   */
  code: string | null;
  severity: HintSeverity;
  /** Observed issue / observation. */
  observation: string;
  /** Likely cause. */
  likelyCause: string;
  /** Suggested adjustment for next time. */
  suggestedAdjustment: string;
  /** Engine confidence in [0,1]. */
  confidence: number;
  /** What drove the hint — which stages / recipe signals. */
  evidence: { stages: BakeStage[]; signals: string[] };
}

export interface BakeAnalysisResult {
  /** Short holistic summary of the bake. */
  summary: string;
  hints: BakeHint[];
  /** Non-fatal notes, e.g. "no crumb photo — limited crumb diagnosis". */
  warnings: string[];
}

/**
 * The envelope returned to clients. The `status` + `analysisId` + `generatedAt`
 * fields make this response shape work for BOTH a synchronous result and a
 * future asynchronous job (which would return status: "processing" and let the
 * client poll). v1 always returns status: "completed".
 */
export interface BakeAnalysisResponse {
  analysisId: string;
  status: 'completed' | 'processing' | 'failed';
  generatedAt: string;
  engine: { name: string; version: string };
  stagesAnalyzed: BakeStage[];
  result: BakeAnalysisResult;
}

// ──────────────────────────── Validation ────────────────────────────────────

interface FieldIssue {
  field: string;
  message: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validates + normalizes the bake-analysis request body. Throws
 * ApiError.badRequest with a `details: FieldIssue[]` payload listing every
 * problem found, so the client can render all errors at once.
 */
export function parseBakeAnalysisRequest(body: unknown): BakeAnalysisRequest {
  const cfg = loadConfig();
  const issues: FieldIssue[] = [];

  if (!isPlainObject(body)) {
    throw ApiError.badRequest('Request body must be a JSON object', [
      { field: '(root)', message: 'expected a JSON object' },
    ]);
  }

  // recipe — required object (fields within are optional; partial recipes are
  // realistic and explicitly supported).
  const recipeRaw = body.recipe;
  if (!isPlainObject(recipeRaw)) {
    issues.push({ field: 'recipe', message: 'is required and must be an object' });
  }

  // stagePhotos — required non-empty array; partial stage coverage allowed.
  const photosRaw = body.stagePhotos;
  const normalizedPhotos: StagePhotoInput[] = [];
  if (!Array.isArray(photosRaw) || photosRaw.length === 0) {
    issues.push({
      field: 'stagePhotos',
      message: 'is required and must be a non-empty array of stage photos',
    });
  } else {
    if (photosRaw.length > cfg.maxStagePhotos) {
      issues.push({
        field: 'stagePhotos',
        message: `must contain at most ${cfg.maxStagePhotos} photos`,
      });
    }
    const seenStages = new Set<string>();
    photosRaw.forEach((photo, i) => {
      const base = `stagePhotos[${i}]`;
      if (!isPlainObject(photo)) {
        issues.push({ field: base, message: 'must be an object' });
        return;
      }
      const stage = photo.stage;
      if (typeof stage !== 'string' || !STAGE_SET.has(stage)) {
        issues.push({
          field: `${base}.stage`,
          message: `must be one of: ${BAKE_STAGES.join(', ')}`,
        });
      } else if (seenStages.has(stage)) {
        issues.push({ field: `${base}.stage`, message: `duplicate stage "${stage}"` });
      } else {
        seenStages.add(stage);
      }

      const ref = photo.imageRef;
      if (!isPlainObject(ref)) {
        issues.push({ field: `${base}.imageRef`, message: 'is required and must be an object' });
      } else {
        const url = ref.url;
        const b64 = ref.base64;
        const hasUrl = typeof url === 'string' && url.length > 0;
        const hasB64 = typeof b64 === 'string' && b64.length > 0;
        if (!hasUrl && !hasB64) {
          issues.push({
            field: `${base}.imageRef`,
            message: 'must provide either "url" or "base64"',
          });
        }
        if (hasUrl && !/^https?:\/\//i.test(url as string)) {
          issues.push({ field: `${base}.imageRef.url`, message: 'must be an http(s) URL' });
        }
        if (hasB64) {
          const decodedLen = Buffer.from(b64 as string, 'base64').length;
          if (decodedLen === 0) {
            issues.push({ field: `${base}.imageRef.base64`, message: 'is not valid base64' });
          } else if (decodedLen > cfg.maxImageBytes) {
            issues.push({
              field: `${base}.imageRef.base64`,
              message: `decoded image exceeds ${Math.floor(cfg.maxImageBytes / 1024)} KB`,
            });
          }
        }
      }

      if (typeof stage === 'string' && STAGE_SET.has(stage) && isPlainObject(ref)) {
        normalizedPhotos.push({
          stage: stage as BakeStage,
          imageRef: {
            url: typeof ref.url === 'string' ? ref.url : undefined,
            base64: typeof ref.base64 === 'string' ? ref.base64 : undefined,
            mimeType: typeof ref.mimeType === 'string' ? ref.mimeType : undefined,
          },
          caption: typeof photo.caption === 'string' ? photo.caption : undefined,
        });
      }
    });
  }

  // metadata — optional; if present must be an object. observations must be
  // string[].
  let metadata: BakeMetadata | undefined;
  if (body.metadata !== undefined) {
    if (!isPlainObject(body.metadata)) {
      issues.push({ field: 'metadata', message: 'must be an object when provided' });
    } else {
      const obs = body.metadata.observations;
      if (obs !== undefined && (!Array.isArray(obs) || obs.some((o) => typeof o !== 'string'))) {
        issues.push({ field: 'metadata.observations', message: 'must be an array of strings' });
      }
      metadata = body.metadata as BakeMetadata;
    }
  }

  if (issues.length > 0) {
    throw ApiError.badRequest('Request validation failed', issues);
  }

  return {
    recipe: recipeRaw as BreadRecipe,
    stagePhotos: normalizedPhotos,
    metadata,
  };
}
