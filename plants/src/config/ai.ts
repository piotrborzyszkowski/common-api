/**
 * Configuration for the plants AI endpoints (/v2/ai/*).
 *
 * Everything that varies per environment (provider, model, key source, limits)
 * lives here so route/service code never reads process.env directly. Mirrors
 * the organizer service's config conventions:
 *   - provider 'openai' | 'mock' — 'mock' is deterministic and network-free,
 *     used by tests and local development without a key.
 *   - the API key is resolved at runtime from AWS Secrets Manager in deployed
 *     environments (apiKeySecretId) and from an env var locally (apiKey).
 */

export interface PlantsAiConfig {
  /** Provider key — selects the implementation in services/aiService. */
  provider: 'openai' | 'mock';
  /** Model id passed to the provider. */
  model: string;
  /** Optional override for OpenAI-compatible base URLs. */
  baseUrl?: string;
  /** Local-dev fallback API key. Deployed envs use apiKeySecretId instead. */
  apiKey?: string;
  /** AWS Secrets Manager secret id (name or ARN) holding the provider key. */
  apiKeySecretId?: string;
  /** JSON field inside the secret payload (default OPENAI_API_KEY). */
  apiKeySecretJsonField: string;
  /** Hard ceiling on output tokens per call. */
  maxOutputTokens: number;
  /** Reasoning effort for gpt-5.x-style models (ignored by models without it). */
  reasoningEffort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  /** Upstream request timeout (ms). AI calls can take tens of seconds. */
  timeoutMs: number;
  /** Max accepted photoBase64 length in bytes (reject 400 above this). */
  maxPhotoBase64Bytes: number;
  /**
   * Longest edge (px) photos are downsized to before being sent to the model.
   * Aspect ratio is preserved and smaller images are left alone. Vision models
   * bill by image tiles, so this is the main cost lever per AI call.
   */
  maxImageEdge: number;
  /** JPEG quality (1-100) used when re-encoding a downsized photo. */
  imageQuality: number;
  /** Shared per-user daily quota across all /v2/ai endpoints. */
  dailyLimit: number;

  // ── /v2/ai/transcribe ──
  /**
   * Speech-to-text model (stage 1). Claude and the GPT chat models take no audio
   * input, so transcription is a separate, dedicated model call — see
   * docs/AI_V4_DESIGN.md.
   */
  sttModel: string;
  /**
   * Model for the stage-2 rewrite that repairs mis-heard plant names. Cheap by
   * design: it edits one sentence. Defaults to the main model.
   */
  transcribeNormalizeModel: string;
  /** Max accepted audioBase64 length in bytes (reject 400 above this). */
  maxAudioBase64Bytes: number;
  /** Longest accepted clip. The field is one sentence; a cap bounds cost. */
  maxAudioSeconds: number;
  /**
   * Per-user daily transcription allowance, in SECONDS of audio — separate from
   * `dailyLimit`, which counts calls. Transcription precedes an identify or
   * suggest call that already costs a unit, so charging it against the same pool
   * would price dictation at two units for one user action.
   */
  transcribeDailySeconds: number;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

let cached: PlantsAiConfig | null = null;

export function loadAiConfig(): PlantsAiConfig {
  if (cached) return cached;

  const nodeEnv = process.env.NODE_ENV || 'development';
  // Tests default to the deterministic mock provider so the suite never needs
  // network access or an API key. Real environments set PLANTS_AI_PROVIDER.
  const defaultProvider = nodeEnv === 'test' ? 'mock' : 'openai';

  cached = {
    provider: (process.env.PLANTS_AI_PROVIDER as PlantsAiConfig['provider']) || defaultProvider,
    model: process.env.PLANTS_AI_MODEL || 'gpt-5.4-mini',
    baseUrl: process.env.PLANTS_AI_BASE_URL,
    apiKey: process.env.PLANTS_AI_API_KEY || process.env.OPENAI_API_KEY,
    apiKeySecretId: process.env.PLANTS_AI_API_KEY_SECRET_ID,
    apiKeySecretJsonField: process.env.PLANTS_AI_API_KEY_SECRET_FIELD || 'OPENAI_API_KEY',
    maxOutputTokens: int('PLANTS_AI_MAX_OUTPUT_TOKENS', 8000),
    reasoningEffort:
      (process.env.PLANTS_AI_REASONING_EFFORT as PlantsAiConfig['reasoningEffort']) || 'low',
    timeoutMs: int('PLANTS_AI_TIMEOUT_MS', 90_000),
    maxPhotoBase64Bytes: int('PLANTS_AI_MAX_PHOTO_B64_BYTES', 10 * 1024 * 1024),
    // Clamped so a bad env value can't disable downsizing or produce a
    // degenerate 1px image.
    maxImageEdge: Math.min(4096, Math.max(256, int('PLANTS_AI_MAX_IMAGE_EDGE', 2048))),
    imageQuality: Math.min(100, Math.max(40, int('PLANTS_AI_IMAGE_QUALITY', 80))),
    dailyLimit: int('PLANTS_AI_DAILY_LIMIT', 20),

    sttModel: process.env.PLANTS_AI_STT_MODEL || 'gpt-4o-mini-transcribe',
    transcribeNormalizeModel:
      process.env.PLANTS_AI_TRANSCRIBE_NORMALIZE_MODEL ||
      process.env.PLANTS_AI_MODEL ||
      'gpt-5.4-mini',
    // ~4 MB of base64 is ~3 MB of audio: over three minutes even at the 128 kbps
    // the mobile recorder uses, so it bounds the worst case without ever getting
    // near a legitimate 60 s clip (~1.3 MB base64).
    maxAudioBase64Bytes: int('PLANTS_AI_MAX_AUDIO_B64_BYTES', 4 * 1024 * 1024),
    maxAudioSeconds: int('PLANTS_AI_MAX_AUDIO_SECONDS', 60),
    transcribeDailySeconds: int('PLANTS_AI_TRANSCRIBE_DAILY_SECONDS', 15 * 60),
  };

  return cached;
}

/** Test helper — clears the memoized config so env changes take effect. */
export function resetAiConfig(): void {
  cached = null;
}
