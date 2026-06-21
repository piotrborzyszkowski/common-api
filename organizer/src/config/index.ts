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

/**
 * Accessory-suggestion endpoint config (POST /v1/organizer/accessory-suggestions).
 *
 * A small text LLM proposes up to `maxSuggestions` complementary items for an
 * organizer item; results are cached in NoSQL keyed by a normalized fingerprint
 * and reused for `cacheTtlDays`. URLs are built server-side against the US Amazon
 * marketplace, with an affiliate tag appended only when `affiliateTag` is set.
 *
 * Provider/model are deliberately separate from the vision config so the cheap
 * text model used here can be tuned independently of the recognition model. The
 * OpenAI API key itself is shared (resolved via services/openAiSecret).
 */
export interface SuggestionConfig {
  /** Provider key — 'openai' (OpenAI-compatible) or 'mock' (network-free tests). */
  provider: 'openai' | 'mock';
  /** Text model id (e.g. gpt-5.4-nano). */
  model: string;
  /** Optional override for OpenAI-compatible base URLs. */
  baseUrl?: string;
  /** Per-1M-token prices (USD) used to estimate cost in telemetry. */
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  /** Hard ceiling on output tokens. */
  maxOutputTokens: number;
  /** Reasoning effort for gpt-5.x-style models (ignored by models without it). */
  reasoningEffort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  /** Max number of complementary suggestions requested/returned (v1: 3). */
  maxSuggestions: number;
  /** Cache lifetime (days) for a generated suggestion set before regeneration. */
  cacheTtlDays: number;
  /** Base Amazon search URL (US marketplace in v1). */
  amazonSearchBase: string;
  /** Affiliate/associate tag; appended only when non-empty, else a plain search URL. */
  affiliateTag: string;
}

/**
 * S3-backed organizer API feature-flag source. Backend-only toggles owned by
 * common-api, deliberately separate from the mobile app's S3 config object so
 * API rollout cadence is independent. The loader (services/featureFlags) reads
 * this object on startup and refreshes on a TTL — never per request. When
 * s3Bucket is unset (local/dev/test) the loader stays on in-code safe defaults.
 */
export interface FeatureFlagConfig {
  /** Bucket holding the flags object. Unset → loader uses code defaults only. */
  s3Bucket?: string;
  /** Object key, e.g. organizer/api/<env>/feature-flags.json. */
  s3Key: string;
  /** Background refresh interval (ms). <= 0 disables periodic refresh. */
  refreshTtlMs: number;
}

/**
 * Datadog (DogStatsD) metrics emission. Lightweight UDP — see services/metrics.
 * Disabled by default; enable in deployed envs where a Datadog agent / DogStatsD
 * endpoint is reachable (host:port). All emission is fire-and-forget and never
 * affects request handling.
 */
export interface MetricsConfig {
  enabled: boolean;
  host: string;
  port: number;
  /** Prefix prepended to every metric name (e.g. "organizer"). */
  prefix: string;
  /** Tags attached to every metric, e.g. ["env:prod","service:organizer-api"]. */
  globalTags: string[];
}

export interface Config {
  port: number;
  nodeEnv: string;
  awsRegion: string;
  logLevel: string;

  dynamoTaxonomyTable: string;
  /** Table caching generated accessory-suggestion sets (keyed by fingerprint, TTL'd). */
  dynamoSuggestionsTable: string;
  dynamoEndpoint?: string;

  /** Max edge length (px) the first-pass image is downsized to. */
  maxImageEdge: number;
  /**
   * Max edge length (px) for the high-resolution retry attempt. Used only when
   * the retry path runs (feature-flagged, on a defined recognition failure).
   */
  maxImageEdgeRetry: number;
  /** Max upload size accepted by the endpoint, in bytes. */
  maxUploadBytes: number;

  /** Below this self-reported certainty we treat the result as "not recognized". */
  minCertainty: number;

  /** Max number of tags returned/persisted per recognition. */
  maxTags: number;

  vision: VisionConfig;
  suggestions: SuggestionConfig;
  taxonomy: TaxonomyLimits;
  flags: FeatureFlagConfig;
  metrics: MetricsConfig;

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

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function csv(name: string): string[] {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
    dynamoSuggestionsTable:
      process.env.DYNAMODB_SUGGESTIONS_TABLE || 'organizer_accessory_suggestions',
    dynamoEndpoint: process.env.DYNAMODB_ENDPOINT,

    maxImageEdge: int('ORGANIZER_MAX_IMAGE_EDGE', 384),
    maxImageEdgeRetry: int('ORGANIZER_MAX_IMAGE_EDGE_RETRY', 1024),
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

    suggestions: {
      provider:
        (process.env.ORGANIZER_SUGGESTIONS_PROVIDER as SuggestionConfig['provider']) ||
        defaultProvider,
      model: process.env.ORGANIZER_SUGGESTIONS_MODEL || 'gpt-5.4-nano',
      baseUrl: process.env.ORGANIZER_SUGGESTIONS_BASE_URL || process.env.ORGANIZER_VISION_BASE_URL,
      inputCostPerMTok: float('ORGANIZER_SUGGESTIONS_INPUT_COST_PER_MTOK', 0.05),
      outputCostPerMTok: float('ORGANIZER_SUGGESTIONS_OUTPUT_COST_PER_MTOK', 0.4),
      maxOutputTokens: int('ORGANIZER_SUGGESTIONS_MAX_OUTPUT_TOKENS', 200),
      reasoningEffort:
        (process.env.ORGANIZER_SUGGESTIONS_REASONING_EFFORT as SuggestionConfig['reasoningEffort']) ||
        'low',
      maxSuggestions: int('ORGANIZER_SUGGESTIONS_MAX', 3),
      cacheTtlDays: int('ORGANIZER_SUGGESTIONS_CACHE_TTL_DAYS', 30),
      amazonSearchBase:
        process.env.ORGANIZER_SUGGESTIONS_AMAZON_SEARCH_BASE || 'https://www.amazon.com/s',
      // Empty by default → plain (non-affiliate) Amazon search URLs.
      affiliateTag: process.env.ORGANIZER_SUGGESTIONS_AMAZON_AFFILIATE_TAG || '',
    },

    taxonomy: {
      topCategories: int('ORGANIZER_TOP_CATEGORIES', 100),
      recentCategories: int('ORGANIZER_RECENT_CATEGORIES', 10),
      topTags: int('ORGANIZER_TOP_TAGS', 100),
      recentTags: int('ORGANIZER_RECENT_TAGS', 10),
    },

    flags: {
      s3Bucket: process.env.ORGANIZER_FLAGS_S3_BUCKET || undefined,
      s3Key:
        process.env.ORGANIZER_FLAGS_S3_KEY ||
        `organizer/api/${nodeEnv === 'production' ? 'prod' : 'dev'}/feature-flags.json`,
      refreshTtlMs: int('ORGANIZER_FLAGS_REFRESH_TTL_MS', 60_000),
    },

    metrics: {
      // Off unless explicitly enabled OR a Datadog agent host is provided.
      enabled: bool(
        'ORGANIZER_METRICS_ENABLED',
        Boolean(process.env.DD_AGENT_HOST || process.env.ORGANIZER_METRICS_HOST),
      ),
      host:
        process.env.ORGANIZER_METRICS_HOST || process.env.DD_AGENT_HOST || '127.0.0.1',
      port: int('ORGANIZER_METRICS_PORT', int('DD_DOGSTATSD_PORT', 8125)),
      prefix: process.env.ORGANIZER_METRICS_PREFIX || 'organizer',
      // Always tag service + env; operators can add more via ORGANIZER_METRICS_TAGS.
      globalTags: [
        `service:${process.env.DD_SERVICE || 'organizer-api'}`,
        `env:${process.env.DD_ENV || nodeEnv}`,
        ...csv('ORGANIZER_METRICS_TAGS'),
      ],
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
