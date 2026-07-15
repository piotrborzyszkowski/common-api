/**
 * OpenAI provider secret loader for the plants AI endpoints.
 *
 * Resolves the provider API key for deployed environments from AWS Secrets
 * Manager using the task's IAM role (no static credentials in the image or
 * task definition). For local development it falls back to an env var so
 * developers never need production credentials.
 *
 * Resolution order:
 *   1. PLANTS_AI_API_KEY_SECRET_ID set → fetch from Secrets Manager (cached)
 *   2. otherwise                       → PLANTS_AI_API_KEY / OPENAI_API_KEY
 *
 * The secret payload may be either a raw string (the key itself) or a JSON
 * object, in which case PLANTS_AI_API_KEY_SECRET_FIELD selects the field
 * (default "OPENAI_API_KEY").
 *
 * SAFETY: the secret value is never logged — only non-sensitive metadata.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { loadAiConfig } from '../config/ai';
import { logger } from '../config/logger';

const CACHE_TTL_MS = 10 * 60 * 1000;

let smClient: SecretsManagerClient | null = null;
let cachedKey: string | null = null;
let cachedAt = 0;

function getClient(): SecretsManagerClient {
  if (!smClient) {
    smClient = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return smClient;
}

function extractKey(raw: string, jsonField: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const val = obj[jsonField];
      if (typeof val === 'string' && val.trim()) return val.trim();
      // JSON without the expected field is a misconfiguration, not a raw key.
      return null;
    } catch {
      // Not valid JSON — fall through and treat as a raw string secret.
    }
  }
  return trimmed || null;
}

async function fetchFromSecretsManager(secretId: string, jsonField: string): Promise<string | null> {
  try {
    const out = await getClient().send(new GetSecretValueCommand({ SecretId: secretId }));
    const raw = out.SecretString;
    if (!raw) {
      logger.error('Plants AI secret has no SecretString value', { secretId });
      return null;
    }
    const key = extractKey(raw, jsonField);
    if (!key) {
      logger.error('Plants AI secret present but no usable key field found', {
        secretId,
        field: jsonField,
      });
    }
    return key;
  } catch (err) {
    // Never include the secret value; only the error message + id.
    logger.error('Failed to fetch plants AI secret from Secrets Manager', {
      secretId,
      error: (err as Error).message,
    });
    return null;
  }
}

/**
 * Returns the resolved OpenAI API key, caching the Secrets Manager lookup for
 * CACHE_TTL_MS so rotation propagates without a redeploy. Throws if no key can
 * be resolved so the caller fails closed rather than calling the provider with
 * an empty credential.
 */
export async function getOpenAiApiKey(): Promise<string> {
  const cfg = loadAiConfig();

  if (cfg.apiKeySecretId) {
    const now = Date.now();
    if (cachedKey && now - cachedAt < CACHE_TTL_MS) {
      return cachedKey;
    }
    const key = await fetchFromSecretsManager(cfg.apiKeySecretId, cfg.apiKeySecretJsonField);
    if (key) {
      cachedKey = key;
      cachedAt = now;
      return key;
    }
    if (cfg.apiKey) {
      logger.warn('Using local env fallback for plants AI key (Secrets Manager unresolved)');
      return cfg.apiKey;
    }
    throw new Error(
      `Plants AI API key could not be resolved from Secrets Manager (${cfg.apiKeySecretId})`,
    );
  }

  if (cfg.apiKey) {
    return cfg.apiKey;
  }

  throw new Error(
    'No plants AI API key configured: set PLANTS_AI_API_KEY_SECRET_ID (deployed) ' +
      'or PLANTS_AI_API_KEY (local development)',
  );
}

/** Test helper — clears the in-memory cache and client. */
export function resetSecretCache(): void {
  cachedKey = null;
  cachedAt = 0;
  smClient = null;
}
