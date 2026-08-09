/**
 * Imported first by v2-api.test.ts. Table names are read when
 * src/config/dynamodb is imported, not per request, so they have to be pinned
 * before the module graph loads — and pinned explicitly, because jest reuses a
 * worker process across test files: whichever Dynamo-backed suite ran first
 * would otherwise leave its table name in process.env for the next one, which
 * then talks to a table that suite already dropped.
 */
process.env.NODE_ENV = 'test';
process.env.DYNAMODB_MAIN_TABLE = 'plantera_main_v2_test';
process.env.DYNAMODB_AI_PENDING_TABLE = 'plantera_ai_pending_v2_test';
process.env.DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-1';
