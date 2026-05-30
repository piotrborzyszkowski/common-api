/**
 * OpenAI provider secret loader.
 *
 * Resolves the vision provider API key for deployed environments from AWS
 * Secrets Manager, using the task's IAM role (no static credentials in the
 * image or task definition). For local development it falls back to an env var
 * so developers never need production credentials.
 *
 * Resolution order:
 *   1. config.vision.apiKeySecretId set  → fetch from Secrets Manager (cached)
 *   2. otherwise                         → config.vision.apiKey (local-dev env)
 *
 * The secret payload may be either:
 *   - a raw string (the key itself), or
 *   - a JSON object, in which case config.vision.apiKeySecretJsonField selects
 *     the field (default "OPENAI_API_KEY").
 *
 * SAFETY: the secret value is never logged. Only non-sensitive metadata
 * (secret id, whether a value was found) is emitted, and even the id is omitted
 * at info level.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { loadConfig } from '../config';
import { logger } from '../config/logger';

const CACHE_TTL_MS = 10 * 60 * 1000;

let smClient: SecretsManagerClient | null = null;
let cachedKey: string | null = null;
let cachedAt = 0;

function getClient(): SecretsManagerClient {
  if (!smClient) {
    smClient = new SecretsManagerClient({ region: loadConfig().awsRegion });
  }
  return smClient;
}

function extractKey(raw: string, jsonField?: string): string | null {
  const trimmed = raw.trim();
  // Try JSON first when the payload looks like an object.
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const field = jsonField || 'OPENAI_API_KEY';
      const val = obj[field];
      if (typeof val === 'string' && val.trim()) return val.trim();
      // JSON without the expected field is a misconfiguration, not a raw key.
      return null;
    } catch {
      // Not valid JSON — fall through and treat as a raw string secret.
    }
  }
  return trimmed || null;
}

async function fetchFromSecretsManager(secretId: string): Promise<string | null> {
  const { vision } = loadConfig();
  try {
    const out = await getClient().send(
      new GetSecretValueCommand({ SecretId: secretId }),
    );
    const raw = out.SecretString;
    if (!raw) {
      logger.error('OpenAI secret has no SecretString value', { secretId });
      return null;
    }
    const key = extractKey(raw, vision.apiKeySecretJsonField);
    if (!key) {
      logger.error('OpenAI secret present but no usable key field found', {
        secretId,
        field: vision.apiKeySecretJsonField,
      });
    }
    return key;
  } catch (err) {
    // Never include the secret value; only the error message + id.
    logger.error('Failed to fetch OpenAI secret from Secrets Manager', {
      secretId,
      error: (err as Error).message,
    });
    return null;
  }
}

/**
 * Returns the resolved OpenAI API key, caching the Secrets Manager lookup for
 * CACHE_TTL_MS so rotation propagates without a redeploy. Throws if no key can
 * be resolved (deployed env with a missing/empty secret, or local env with no
 * fallback) so the caller fails closed rather than calling the provider with an
 * empty credential.
 */
export async function getOpenAiApiKey(): Promise<string> {
  const { vision } = loadConfig();

  if (vision.apiKeySecretId) {
    const now = Date.now();
    if (cachedKey && now - cachedAt < CACHE_TTL_MS) {
      return cachedKey;
    }
    const key = await fetchFromSecretsManager(vision.apiKeySecretId);
    if (key) {
      cachedKey = key;
      cachedAt = now;
      return key;
    }
    // Secret configured but unresolved — fall back to env only as a last resort
    // (useful when a developer sets both), otherwise fail closed.
    if (vision.apiKey) {
      logger.warn('Using local env fallback for OpenAI key (Secrets Manager unresolved)');
      return vision.apiKey;
    }
    throw new Error(
      `OpenAI API key could not be resolved from Secrets Manager (${vision.apiKeySecretId})`,
    );
  }

  if (vision.apiKey) {
    return vision.apiKey;
  }

  throw new Error(
    'No OpenAI API key configured: set ORGANIZER_VISION_API_KEY_SECRET_ID (deployed) ' +
      'or ORGANIZER_VISION_API_KEY (local development)',
  );
}

/** Test helper — clears the in-memory cache and client. */
export function resetSecretCache(): void {
  cachedKey = null;
  cachedAt = 0;
  smClient = null;
}
