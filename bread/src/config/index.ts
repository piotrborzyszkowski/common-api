/**
 * Central configuration for the Bread Baking Assistant analysis service.
 *
 * Everything that varies per environment (engine choice, image/photo bounds,
 * auth + rate-limit toggles) lives here so feature code never reads process.env
 * directly. This keeps the bake-analysis endpoint engine-agnostic — the
 * analysis engine can be swapped via BREAD_ANALYSIS_ENGINE without touching
 * route or contract code.
 *
 * Auth and rate-limiting are intentionally OFF by default: v1 is meant to ship
 * "internal/private first" (see README → Open questions). They flip on purely
 * via config once the endpoint is exposed publicly — no code change needed.
 */

export interface EngineConfig {
  /** Selects the implementation in services/analysisEngine. */
  provider: 'rules' | 'mock';
  /** Reported back to clients so they can correlate behavior with engine versions. */
  version: string;
}

export interface AuthConfig {
  /**
   * When true, the bake-analysis route requires a valid app key. Auto-enabled
   * whenever BREAD_APP_KEYS is set, or forced via BREAD_AUTH_REQUIRED=true.
   */
  enabled: boolean;
  /** Comma-separated app keys accepted when auth is enabled (local/dev + small deploys). */
  envKeys: string[];

  /**
   * When true, the route enforces per-device + per-IP sliding-window limits.
   * Requires callers to send X-Device-Id. Off by default so internal callers
   * aren't forced to mint device ids.
   */
  rateLimitEnabled: boolean;
  rateLimitDeviceWindowMs: number;
  rateLimitDeviceMax: number;
  rateLimitIpWindowMs: number;
  rateLimitIpMax: number;
}

export interface Config {
  port: number;
  nodeEnv: string;
  logLevel: string;

  /** Max number of stage photos accepted in a single request. */
  maxStagePhotos: number;
  /** Max decoded size (bytes) of a single inline base64 photo. */
  maxImageBytes: number;
  /** Express JSON body limit. Sized to hold a handful of inline base64 photos. */
  maxRequestBytes: number;

  engine: EngineConfig;
  auth: AuthConfig;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

let cached: Config | null = null;

export function loadConfig(): Config {
  if (cached) return cached;

  const nodeEnv = process.env.NODE_ENV || 'development';

  // Default to the deterministic 'mock' engine in tests so the suite stays
  // stable and network-free; real environments default to the v1 'rules' engine.
  const defaultProvider = nodeEnv === 'test' ? 'mock' : 'rules';

  const envKeys = (process.env.BREAD_APP_KEYS || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

  cached = {
    port: int('PORT', 3004),
    nodeEnv,
    logLevel: process.env.LOG_LEVEL || 'info',

    maxStagePhotos: int('BREAD_MAX_STAGE_PHOTOS', 8),
    maxImageBytes: int('BREAD_MAX_IMAGE_BYTES', 6 * 1024 * 1024),
    maxRequestBytes: int('BREAD_MAX_REQUEST_BYTES', 32 * 1024 * 1024),

    engine: {
      provider: (process.env.BREAD_ANALYSIS_ENGINE as EngineConfig['provider']) || defaultProvider,
      version: process.env.BREAD_ENGINE_VERSION || '1.0.0',
    },

    auth: {
      enabled: bool('BREAD_AUTH_REQUIRED', envKeys.length > 0),
      envKeys,
      rateLimitEnabled: bool('BREAD_RATE_LIMIT_ENABLED', false),
      rateLimitDeviceWindowMs: int('BREAD_RATE_LIMIT_DEVICE_WINDOW_MS', 60_000),
      rateLimitDeviceMax: int('BREAD_RATE_LIMIT_DEVICE_MAX', 20),
      rateLimitIpWindowMs: int('BREAD_RATE_LIMIT_IP_WINDOW_MS', 60_000),
      rateLimitIpMax: int('BREAD_RATE_LIMIT_IP_MAX', 120),
    },
  };

  return cached;
}

/** Test helper — clears the memoized config so env changes take effect. */
export function resetConfig(): void {
  cached = null;
}
