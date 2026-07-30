/**
 * Imported first by sync-api.test.ts so the DynamoDB config picks these up when
 * the module graph loads. The sync suite creates and drops its own table:
 * jest runs test files in parallel workers, and sharing `plantera_main` with
 * v2-api.test.ts would let one suite delete the other's table mid-run.
 */
process.env.NODE_ENV = 'test';
process.env.DYNAMODB_MAIN_TABLE = 'plantera_main_sync_test';
process.env.DYNAMODB_AI_PENDING_TABLE = 'plantera_ai_pending_sync_test';
process.env.DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';
process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-1';
process.env.COGNITO_USER_POOL_ID = 'us-east-1_test';
process.env.COGNITO_CLIENT_ID = 'test-client-id';
