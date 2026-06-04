/**
 * App-key store for app-level authentication.
 *
 * Real server-side secrets (the set of valid app keys) live in AWS SSM
 * Parameter Store under config.auth.ssmKeysParam — the ECS task role is already
 * granted ssm:GetParameter on /common-api/<env>/* (see infra/.../ecs/main.tf).
 * The parameter value may be either a JSON array of strings or a CSV.
 *
 * For local/dev a CSV fallback (ORGANIZER_APP_KEYS) is supported so the service
 * runs without AWS. Keys are cached in memory with a short TTL so rotation in
 * SSM takes effect without a redeploy.
 *
 * SECURITY NOTE: a key shipped inside a mobile app must be treated as
 * extractable. These keys are a low-trust gate against anonymous abuse, not a
 * high-trust authN control. See organizer/README.md for the threat model and
 * rotation procedure.
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { loadConfig } from '../config';
import { logger } from '../config/logger';

const CACHE_TTL_MS = 5 * 60 * 1000;

let ssmClient: SSMClient | null = null;
let cachedKeys: Set<string> | null = null;
let cachedAt = 0;

function getSsm(): SSMClient {
  if (!ssmClient) {
    ssmClient = new SSMClient({ region: loadConfig().awsRegion });
  }
  return ssmClient;
}

function parseKeys(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return arr.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      // fall through to CSV parsing
    }
  }
  return trimmed
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

async function loadFromSsm(): Promise<string[]> {
  const config = loadConfig();
  try {
    const out = await getSsm().send(
      new GetParameterCommand({ Name: config.auth.ssmKeysParam, WithDecryption: true }),
    );
    const value = out.Parameter?.Value;
    return value ? parseKeys(value) : [];
  } catch (err) {
    // Missing parameter / no AWS creds (e.g. local dev) — fall back to env keys.
    logger.warn('Could not load app keys from SSM; using env fallback', {
      param: config.auth.ssmKeysParam,
      error: (err as Error).message,
    });
    return [];
  }
}

/** Returns the current set of valid app keys, refreshing from SSM on TTL. */
export async function getValidKeys(): Promise<Set<string>> {
  const now = Date.now();
  if (cachedKeys && now - cachedAt < CACHE_TTL_MS) {
    return cachedKeys;
  }

  const config = loadConfig();
  const keys = new Set<string>(config.auth.envKeys);

  for (const k of await loadFromSsm()) {
    keys.add(k);
  }

  cachedKeys = keys;
  cachedAt = now;
  return keys;
}

export async function isValidKey(key: string | undefined | null): Promise<boolean> {
  if (!key) return false;
  const keys = await getValidKeys();
  return keys.has(key);
}

/** Test helper — drops the in-memory cache. */
export function resetKeyCache(): void {
  cachedKeys = null;
  cachedAt = 0;
}
