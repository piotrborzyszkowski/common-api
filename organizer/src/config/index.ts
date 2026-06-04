/**
 * Central configuration for the organizer recognition service.
 *
 * Everything that varies per environment (model choice, table names, candidate
 * limits, image bounds) lives here so feature code never reads process.env
 * directly. This keeps the recognition endpoint provider/model-agnostic — the
 * model can be swapped via env without touching route or service code.
 */

export interface VisionConfig {
  /** Provider key — selects the implementation in services/visionGateway. */
  provider: 'openai' | 'mock';
  /** Model id passed to the provider (e.g. gpt-5.4-nano). */
  model: string;
  /** Optional override for OpenAI-compatible base URLs. */
  baseUrl?: string;
  /**
   * Local-dev fallback for the provider API key. In deployed environments the
   * key is NOT set here — it is fetched at runtime from AWS Secrets Manager
   * (see apiKeySecretId). Treat any value here as dev-only.
   */
  apiKey?: string;
  /**
   * AWS Secrets Manager secret id (name or ARN) holding the provider API key.
   * When set, the vision gateway resolves the key from Secrets Manager at
   * runtime using the task IAM role instead of reading apiKey.
   */
  apiKeySecretId?: string;
  /**
   * If the secret stores JSON (e.g. {"OPENAI_API_KEY":"sk-..."}), the field to
   * read. When unset, the secret's whole string value is used as the key.
   */
  apiKeySecretJsonField?: string;
  /** Per-1M-token prices (USD) used to estimate cost in telemetry. */
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  /** Hard ceiling on output tokens. */
  maxOutputTokens: number;
  /**
   * Reasoning effort for gpt-5.x-style models. Default 'low' — a little
   * reasoning measurably improves categorization quality while staying fast and
   * cheap; 'none' is also fine if you want minimum latency/cost. Supported
   * values vary by model (e.g. none|low|medium|high|xhigh); ignored by models
   * without reasoning support.
   */
  reasoningEffort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

export interface TaxonomyLimits {
  topCategories: number;
  recentCategories: number;
  topTags: number;
  recentTags: number;
}

export interface Config {
  port: number;
  nodeEnv: string;
  awsRegion: string;
  logLevel: string;

  dynamoTaxonomyTable: string;
  dynamoEndpoint?: string;

  /** Max edge length (px) the image is downsized to before model submission. */
  maxImageEdge: number;
  /** Max upload size accepted by the endpoint, in bytes. */
  maxUploadBytes: number;

  /** Below this self-reported certainty we treat the result as "not recognized". */
  minCertainty: number;

  /** Max number of tags returned/persisted per recognition. */
  maxTags: number;

  vision: VisionConfig;
  taxonomy: TaxonomyLimits;

  auth: {
    /** SSM parameter path holding the JSON array / CSV of valid app keys. */
    ssmKeysParam: string;
    /** Comma-separated fallback keys for local/dev when SSM is unavailable. */
    envKeys: string[];
    /** Per-device (X-Device-Id) sliding-window limit. */
    rateLimitDeviceWindowMs: number;
    rateLimitDeviceMax: number;
    /** Per-IP sliding-window limit — backstop against distributed floods. */
    rateLimitIpWindowMs: number;
    rateLimitIpMax: number;
  };
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

function float(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseFloat(raw);
  return Number.isNaN(n) ? fallback : n;
}

let cached: Config | null = null;

export function loadConfig(): Config {
  if (cached) return cached;

  const nodeEnv = process.env.NODE_ENV || 'development';

  // Default to the deterministic mock provider in tests so the suite never
  // needs network access or an API key. Real environments set ORGANIZER_VISION_PROVIDER.
  const defaultProvider = nodeEnv === 'test' ? 'mock' : 'openai';

  cached = {
    port: int('PORT', 3003),
    nodeEnv,
    awsRegion: process.env.AWS_REGION || 'us-east-1',
    logLevel: process.env.LOG_LEVEL || 'info',

    dynamoTaxonomyTable: process.env.DYNAMODB_TAXONOMY_TABLE || 'organizer_taxonomy',
    dynamoEndpoint: process.env.DYNAMODB_ENDPOINT,

    maxImageEdge: int('ORGANIZER_MAX_IMAGE_EDGE', 384),
    maxUploadBytes: int('ORGANIZER_MAX_UPLOAD_BYTES', 10 * 1024 * 1024),

    minCertainty: float('ORGANIZER_MIN_CERTAINTY', 0.6),
    maxTags: int('ORGANIZER_MAX_TAGS', 5),

    vision: {
      provider: (process.env.ORGANIZER_VISION_PROVIDER as VisionConfig['provider']) || defaultProvider,
      model: process.env.ORGANIZER_VISION_MODEL || 'gpt-5.4-nano',
      baseUrl: process.env.ORGANIZER_VISION_BASE_URL,
      apiKey: process.env.ORGANIZER_VISION_API_KEY || process.env.OPENAI_API_KEY,
      apiKeySecretId: process.env.ORGANIZER_VISION_API_KEY_SECRET_ID,
      apiKeySecretJsonField:
        process.env.ORGANIZER_VISION_API_KEY_SECRET_FIELD || 'OPENAI_API_KEY',
      inputCostPerMTok: float('ORGANIZER_VISION_INPUT_COST_PER_MTOK', 0.05),
      outputCostPerMTok: float('ORGANIZER_VISION_OUTPUT_COST_PER_MTOK', 0.4),
      maxOutputTokens: int('ORGANIZER_VISION_MAX_OUTPUT_TOKENS', 300),
      reasoningEffort:
        (process.env.ORGANIZER_VISION_REASONING_EFFORT as VisionConfig['reasoningEffort']) ||
        'low',
    },

    taxonomy: {
      topCategories: int('ORGANIZER_TOP_CATEGORIES', 100),
      recentCategories: int('ORGANIZER_RECENT_CATEGORIES', 10),
      topTags: int('ORGANIZER_TOP_TAGS', 100),
      recentTags: int('ORGANIZER_RECENT_TAGS', 10),
    },

    auth: {
      ssmKeysParam:
        process.env.ORGANIZER_APP_KEYS_SSM_PARAM ||
        `/common-api/${nodeEnv === 'production' ? 'prod' : 'dev'}/organizer/app-keys`,
      envKeys: (process.env.ORGANIZER_APP_KEYS || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),
      rateLimitDeviceWindowMs: int('ORGANIZER_RATE_LIMIT_DEVICE_WINDOW_MS', 1_000),
      rateLimitDeviceMax: int('ORGANIZER_RATE_LIMIT_DEVICE_MAX', 1),
      rateLimitIpWindowMs: int('ORGANIZER_RATE_LIMIT_IP_WINDOW_MS', 1_000),
      rateLimitIpMax: int('ORGANIZER_RATE_LIMIT_IP_MAX', 10),
    },
  };

  return cached;
}

/** Test helper — clears the memoized config so env changes take effect. */
export function resetConfig(): void {
  cached = null;
}
