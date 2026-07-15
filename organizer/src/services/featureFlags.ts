/**
 * Organizer API feature flags — centralized, S3-backed, safe-by-default.
 *
 * This is the single backend-side source of truth for organizer API toggles.
 * Request handlers must read flags through getFlag()/getResolvedFlags() and
 * never reach into S3 themselves.
 *
 * Design (kept intentionally small):
 *   - In-code defaults (FLAG_DEFAULTS) are the authoritative safe baseline.
 *   - On startup initFeatureFlags() does one best-effort S3 load and then a
 *     periodic background refresh on a TTL. Reads are served from an in-memory
 *     snapshot, so NO request path ever performs an S3 fetch.
 *   - Parsing is defensive: unknown fields are ignored, only known flags with
 *     the expected (boolean) type are accepted, everything else keeps its
 *     default. Any failure (no bucket, S3 error, malformed/partial JSON) leaves
 *     the previous good snapshot (or defaults) in place — config problems never
 *     break request handling.
 *
 * Config object contract (versioned, forward-compatible):
 *   { "version": 1, "flags": { "OrganizerRecognitionHighResRetryEnabled": false } }
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '../config';
import { logger } from '../config/logger';

export type OrganizerFlagName =
  | 'OrganizerRecognitionHighResRetryEnabled'
  | 'OrganizerAccessorySuggestionsEnabled';

/** Authoritative in-code safe defaults. Used whenever S3 can't be resolved. */
export const FLAG_DEFAULTS: Record<OrganizerFlagName, boolean> = {
  OrganizerRecognitionHighResRetryEnabled: false,
  OrganizerAccessorySuggestionsEnabled: false,
};

export interface ResolvedFlags {
  flags: Record<OrganizerFlagName, boolean>;
  /** version field from the loaded config, or null when running on defaults. */
  version: number | null;
  /** True when no remote config has been successfully applied. */
  usedDefaults: boolean;
  /** Epoch ms of the last successful S3 load, or null. */
  loadedAt: number | null;
}

function defaultSnapshot(): ResolvedFlags {
  return { flags: { ...FLAG_DEFAULTS }, version: null, usedDefaults: true, loadedAt: null };
}

let snapshot: ResolvedFlags = defaultSnapshot();
let lastAttemptAt = 0;
let inflight: Promise<void> | null = null;
let s3: S3Client | null = null;
let refreshTimer: NodeJS.Timeout | null = null;

function getS3(): S3Client {
  if (!s3) {
    s3 = new S3Client({ region: loadConfig().awsRegion });
  }
  return s3;
}

/**
 * Coerces arbitrary parsed JSON into a full known-flag map. Unknown keys are
 * dropped; non-boolean values fall back to the in-code default for that flag,
 * so a partial or partially-invalid object is always usable.
 */
export function parseFlagConfig(raw: string): {
  version: number | null;
  flags: Record<OrganizerFlagName, boolean>;
} {
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('config root is not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === 'number' ? obj.version : null;

  const flags: Record<OrganizerFlagName, boolean> = { ...FLAG_DEFAULTS };
  const incoming = obj.flags;
  if (incoming && typeof incoming === 'object') {
    const map = incoming as Record<string, unknown>;
    for (const name of Object.keys(FLAG_DEFAULTS) as OrganizerFlagName[]) {
      const v = map[name];
      if (typeof v === 'boolean') flags[name] = v;
    }
  }
  return { version, flags };
}

async function loadOnce(): Promise<void> {
  const { flags: cfg } = loadConfig();
  lastAttemptAt = Date.now();

  // No remote source configured (local/dev/test) — stay on code defaults.
  if (!cfg.s3Bucket) return;

  try {
    const out = await getS3().send(
      new GetObjectCommand({ Bucket: cfg.s3Bucket, Key: cfg.s3Key }),
    );
    const body = await out.Body?.transformToString();
    if (!body) throw new Error('empty object body');

    const { version, flags } = parseFlagConfig(body);
    snapshot = { flags, version, usedDefaults: false, loadedAt: Date.now() };
    logger.info('feature_flags_loaded', {
      bucket: cfg.s3Bucket,
      key: cfg.s3Key,
      version,
      flags,
    });
  } catch (err) {
    // Keep the previous snapshot (defaults or last good load). Never throw.
    logger.warn('feature_flags_load_failed', {
      bucket: cfg.s3Bucket,
      key: cfg.s3Key,
      usingDefaults: snapshot.usedDefaults,
      version: snapshot.version,
      error: (err as Error).message,
    });
  }
}

/** De-duplicates concurrent refreshes onto a single in-flight load. */
function refresh(): Promise<void> {
  if (!inflight) {
    inflight = loadOnce().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/**
 * Performs the initial load and starts the background TTL refresh. Safe to call
 * once at startup; awaiting is optional (it never rejects). Subsequent calls are
 * no-ops while a timer is already running.
 */
export async function initFeatureFlags(): Promise<void> {
  await refresh();

  const { flags: cfg } = loadConfig();
  if (cfg.s3Bucket && cfg.refreshTtlMs > 0 && !refreshTimer) {
    refreshTimer = setInterval(() => {
      void refresh();
    }, cfg.refreshTtlMs);
    // Don't keep the event loop (or the test runner) alive for refreshes.
    refreshTimer.unref?.();
  }
}

/** Synchronous, hot-path-safe read of a single flag from the cached snapshot. */
export function getFlag(name: OrganizerFlagName): boolean {
  return snapshot.flags[name];
}

/** Snapshot of all resolved flags plus provenance, for logging/diagnostics. */
export function getResolvedFlags(): ResolvedFlags {
  return { ...snapshot, flags: { ...snapshot.flags } };
}

/** Test helper — resets cache, timer and client to a clean default state. */
export function resetFeatureFlags(): void {
  snapshot = defaultSnapshot();
  lastAttemptAt = 0;
  inflight = null;
  s3 = null;
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/** Test helper — force a flag value without touching S3. */
export function setFlagForTest(name: OrganizerFlagName, value: boolean): void {
  snapshot = {
    ...snapshot,
    flags: { ...snapshot.flags, [name]: value },
    usedDefaults: false,
  };
}
