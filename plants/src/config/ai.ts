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
  };

  return cached;
}

/** Test helper — clears the memoized config so env changes take effect. */
export function resetAiConfig(): void {
  cached = null;
}
