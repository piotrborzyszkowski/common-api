/**
 * Central configuration for the baking (Bread Baking Assistant) service.
 *
 * Everything that varies per environment (table names, auth) lives here so
 * feature code never reads process.env directly.
 */

export interface Config {
  port: number;
  nodeEnv: string;
  awsRegion: string;
  logLevel: string;

  /** DynamoDB table holding template ratings. */
  dynamoRatingsTable: string;
  /** Local DynamoDB endpoint (set for dev/tests; omit in AWS). */
  dynamoEndpoint?: string;

  /** Max length accepted for the optional free-text comment. */
  maxCommentLength: number;

  auth: {
    /** SSM parameter path holding the JSON array / CSV of valid app keys. */
    ssmKeysParam: string;
    /** Comma-separated fallback keys for local/dev when SSM is unavailable. */
    envKeys: string[];
  };
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

let cached: Config | null = null;

export function loadConfig(): Config {
  if (cached) return cached;

  const nodeEnv = process.env.NODE_ENV || 'development';

  cached = {
    port: int('PORT', 3004),
    nodeEnv,
    awsRegion: process.env.AWS_REGION || 'us-east-1',
    logLevel: process.env.LOG_LEVEL || 'info',

    dynamoRatingsTable: process.env.DYNAMODB_RATINGS_TABLE || 'baking_template_ratings',
    dynamoEndpoint: process.env.DYNAMODB_ENDPOINT,

    maxCommentLength: int('BAKING_MAX_COMMENT_LENGTH', 2000),

    auth: {
      ssmKeysParam:
        process.env.BAKING_APP_KEYS_SSM_PARAM ||
        `/common-api/${nodeEnv === 'production' ? 'prod' : 'dev'}/baking/app-keys`,
      envKeys: (process.env.BAKING_APP_KEYS || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),
    },
  };

  return cached;
}

/** Test helper — clears the memoized config so env changes take effect. */
export function resetConfig(): void {
  cached = null;
}
